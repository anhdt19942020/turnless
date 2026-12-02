import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');

let bundleDir = '';
let TurnlessMcpServer;
let applyEditsTool;
let runChecksTool;
let stdioServerPath = '';

before(async () => {
  bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnless-test-mcp-'));
  await esbuild.build({
    entryPoints: [
      path.join(ROOT_DIR, 'src/mcp/server.ts'),
      path.join(ROOT_DIR, 'src/tools/apply-edits.ts'),
      path.join(ROOT_DIR, 'src/tools/run-checks.ts'),
    ],
    outdir: bundleDir,
    outbase: path.join(ROOT_DIR, 'src'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    outExtension: { '.js': '.mjs' },
    logLevel: 'silent',
  });

  const serverMod = await import(pathToFileURL(path.join(bundleDir, 'mcp/server.mjs')).href);
  const applyMod = await import(pathToFileURL(path.join(bundleDir, 'tools/apply-edits.mjs')).href);
  const checksMod = await import(pathToFileURL(path.join(bundleDir, 'tools/run-checks.mjs')).href);

  TurnlessMcpServer = serverMod.TurnlessMcpServer;
  applyEditsTool = applyMod.applyEditsTool;
  runChecksTool = checksMod.runChecksTool;

  stdioServerPath = path.join(bundleDir, 'mock-stdio-server.mjs');
  fs.writeFileSync(
    stdioServerPath,
    [
      `import { TurnlessMcpServer } from './mcp/server.mjs';`,
      `import { applyEditsTool } from './tools/apply-edits.mjs';`,
      `import { runChecksTool } from './tools/run-checks.mjs';`,
      `const cwd = process.argv[2] || process.cwd();`,
      `const server = new TurnlessMcpServer(cwd);`,
      `server.registerTool(applyEditsTool);`,
      `server.registerTool(runChecksTool);`,
      `server.startStdio();`,
      '',
    ].join('\n'),
  );
});

after(() => {
  if (bundleDir) {
    fs.rmSync(bundleDir, { recursive: true, force: true });
  }
});

async function captureHandleMessage(server, msg) {
  const chunks = [];
  const originalWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, encoding, callback) => {
    const str = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    if (str.startsWith('{"jsonrpc":')) {
      chunks.push(str);
      if (typeof encoding === 'function') encoding();
      else if (typeof callback === 'function') callback();
      return true;
    }
    return originalWrite(chunk, encoding, callback);
  };
  try {
    await server.handleMessage(msg);
  } finally {
    process.stdout.write = originalWrite;
  }
  const combined = chunks.join('').trim();
  return combined ? combined.split('\n').map((line) => JSON.parse(line)) : [];
}

describe('TurnlessMcpServer handleMessage', () => {
  it('negotiates 2025-03-26 and 2024-11-05 protocol versions and handles ping', async () => {
    const server = new TurnlessMcpServer(os.tmpdir());
    server.registerTool(applyEditsTool);
    server.registerTool(runChecksTool);

    const initNew = await captureHandleMessage(server, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26' },
    });
    assert.equal(initNew.length, 1);
    assert.equal(initNew[0].id, 1);
    assert.equal(initNew[0].result.protocolVersion, '2025-03-26');
    assert.equal(initNew[0].result.serverInfo.name, 'turnless');

    const initOld = await captureHandleMessage(server, {
      jsonrpc: '2.0',
      id: 2,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05' },
    });
    assert.equal(initOld[0].result.protocolVersion, '2024-11-05');

    const initFallback = await captureHandleMessage(server, {
      jsonrpc: '2.0',
      id: 3,
      method: 'initialize',
      params: { protocolVersion: '1999-01-01' },
    });
    assert.equal(initFallback[0].result.protocolVersion, '2024-11-05');

    const notif = await captureHandleMessage(server, {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
    assert.equal(notif.length, 0);

    const ping = await captureHandleMessage(server, {
      jsonrpc: '2.0',
      id: 4,
      method: 'ping',
    });
    assert.deepEqual(ping[0], { jsonrpc: '2.0', id: 4, result: {} });
  });

  it('handles tools/list, valid tools/call, unknown tool, and unknown method', async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'turnless-mcp-ws-'));
    try {
      const server = new TurnlessMcpServer(ws);
      server.registerTool(applyEditsTool);
      server.registerTool(runChecksTool);

      const listRes = await captureHandleMessage(server, {
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/list',
      });
      const names = listRes[0].result.tools.map((t) => t.name);
      assert.deepEqual(names, ['apply_edits', 'run_checks']);

      const callRes = await captureHandleMessage(server, {
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'apply_edits',
          arguments: {
            edits: [{ path: 'hello.txt', create: 'world\n' }],
          },
        },
      });
      assert.equal(callRes[0].result.isError, false);
      assert.equal(fs.readFileSync(path.join(ws, 'hello.txt'), 'utf8'), 'world\n');

      const unknownTool = await captureHandleMessage(server, {
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: { name: 'no_such_tool', arguments: {} },
      });
      assert.equal(unknownTool[0].error.code, -32602);

      const unknownMethod = await captureHandleMessage(server, {
        jsonrpc: '2.0',
        id: 13,
        method: 'resources/list',
      });
      assert.equal(unknownMethod[0].error.code, -32601);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe('TurnlessMcpServer stdio process', () => {
  it('handles JSON parse errors and full JSON-RPC stdio session cleanly', async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'turnless-stdio-ws-'));
    try {
      const child = spawn(process.execPath, [stdioServerPath, ws], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });

      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8');
      });

      const messages = [
        '{broken-json',
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-03-26' },
        }),
        JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
        JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }),
        JSON.stringify({
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: {
            name: 'run_checks',
            arguments: {
              commands: [{ name: 'ok', command: 'node -e "console.log(123)"' }],
            },
          },
        }),
      ];

      child.stdin.write(`${messages.join('\n')}\n`);
      child.stdin.end();

      const exitCode = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          reject(new Error('Mock stdio server timed out'));
        }, 8000);
        child.on('close', (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });

      assert.equal(exitCode, 0, `stderr: ${stderr}`);
      const responses = stdout
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));

      assert.equal(responses.length, 5);
      assert.equal(responses[0].error.code, -32700);
      assert.equal(responses[1].id, 1);
      assert.equal(responses[1].result.protocolVersion, '2025-03-26');
      assert.deepEqual(responses[2], { jsonrpc: '2.0', id: 2, result: {} });
      assert.equal(responses[3].id, 3);
      assert.equal(responses[3].result.tools.length, 2);
      assert.equal(responses[4].id, 4);
      assert.equal(responses[4].result.isError, false);
      assert.match(responses[4].result.content[0].text, /1\/1 passed/);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });
});
