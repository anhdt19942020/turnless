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
let createTurnlessServer;
let applyEditsTool;
let runChecksTool;
let stdioServerPath = '';

before(async () => {
  bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnless-test-mcp-'));
  await esbuild.build({
    entryPoints: [
      path.join(ROOT_DIR, 'src/mcp/server.ts'),
      path.join(ROOT_DIR, 'src/server-entry.ts'),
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
  const entryMod = await import(pathToFileURL(path.join(bundleDir, 'server-entry.mjs')).href);
  const applyMod = await import(pathToFileURL(path.join(bundleDir, 'tools/apply-edits.mjs')).href);
  const checksMod = await import(pathToFileURL(path.join(bundleDir, 'tools/run-checks.mjs')).href);

  TurnlessMcpServer = serverMod.TurnlessMcpServer;
  createTurnlessServer = entryMod.createTurnlessServer;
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
      assert.deepEqual(names, ['batch_edit', 'batch_check']);

      const callRes = await captureHandleMessage(server, {
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'batch_edit',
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

  it('registers all 5 batch_* tools with bounded tools/list schema and optional snapshot instructions', async () => {
    const defaultServer = createTurnlessServer(ROOT_DIR);
    const defaultInit = await captureHandleMessage(defaultServer, {
      jsonrpc: '2.0',
      id: 20,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26' },
    });
    assert.equal(defaultInit[0].result.serverInfo.version, '0.2.4');
    assert.equal(defaultInit[0].result.instructions, undefined);

    const listRes = await captureHandleMessage(defaultServer, {
      jsonrpc: '2.0',
      id: 21,
      method: 'tools/list',
    });
    const tools = listRes[0].result.tools;
    assert.deepEqual(
      tools.map((t) => t.name),
      ['batch_search', 'batch_outline', 'batch_read', 'batch_edit', 'batch_check'],
    );
    const search = tools.find((tool) => tool.name === 'batch_search');
    assert.ok(search.inputSchema.properties.queries.items.properties.outputMode.enum.includes('symbols'));
    const payloadStr = JSON.stringify({ tools });
    const bytes = Buffer.byteLength(payloadStr, 'utf8');
    assert.ok(bytes > 500 && bytes < 8000, `Unexpected tools/list schema size: ${bytes} bytes`);

    const instrServer = createTurnlessServer(ROOT_DIR, { snapshotInstructions: true });
    const instrInit = await captureHandleMessage(instrServer, {
      jsonrpc: '2.0',
      id: 22,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26' },
    });
    assert.match(instrInit[0].result.instructions, /turnless workspace snapshot/);
    const tipLine = instrInit[0].result.instructions
      .split(/\r?\n/)
      .find((line) => line.startsWith('Tip:')) ?? '';
    assert.match(tipLine, /batch_search/);
    assert.match(tipLine, /batch_outline/);
    assert.match(tipLine, /batch_read/);
    assert.match(tipLine, /batch_edit/);
    assert.match(tipLine, /batch_check/);
    assert.doesNotMatch(tipLine, /\b(outline|read_ranges|apply_edits|run_checks)\b/);
  });

  it('emits Root hint in snapshot only for linked git worktrees (.git file) and omits it for normal repos', async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'turnless-snap-wt-'));
    const worktreeDir = path.join(tmpBase, 'linked-wt');
    const normalRepoDir = path.join(tmpBase, 'normal-repo');
    fs.mkdirSync(worktreeDir, { recursive: true });
    fs.mkdirSync(path.join(normalRepoDir, '.git'), { recursive: true });
    fs.writeFileSync(path.join(worktreeDir, '.git'), 'gitdir: /tmp/fake/.git/worktrees/linked-wt\n', 'utf8');

    try {
      const wtServer = createTurnlessServer(worktreeDir, { snapshotInstructions: true });
      const wtInit = await captureHandleMessage(wtServer, {
        jsonrpc: '2.0',
        id: 23,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26' },
      });
      const wtInstr = wtInit[0].result.instructions;
      assert.match(wtInstr, /\[turnless workspace snapshot: linked-wt\]/);
      assert.ok(
        wtInstr.includes(`Root: ${path.resolve(worktreeDir)} (git worktree — use relative paths)`),
        `Expected worktree Root line in snapshot, got:\n${wtInstr}`,
      );

      const normalServer = createTurnlessServer(normalRepoDir, { snapshotInstructions: true });
      const normalInit = await captureHandleMessage(normalServer, {
        jsonrpc: '2.0',
        id: 24,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26' },
      });
      const normalInstr = normalInit[0].result.instructions;
      assert.match(normalInstr, /\[turnless workspace snapshot: normal-repo\]/);
      assert.doesNotMatch(normalInstr, /^Root:/m);
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
    }
  });

  it('supports claudeMode routing instructions, batch_search alwaysLoad _meta, and <8000-byte wire payload without changing defaults', async () => {
    const expectedPrefix =
      'For 2+ independent searches, use one `batch_search` call with `queries[]` instead of separate Grep, Glob, or shell searches.';

    const claudeServer = createTurnlessServer(ROOT_DIR, { claudeMode: true });
    const claudeInit = await captureHandleMessage(claudeServer, {
      jsonrpc: '2.0',
      id: 40,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26' },
    });
    const instr = claudeInit[0].result.instructions;
    assert.equal(typeof instr, 'string');
    assert.ok(instr.startsWith(expectedPrefix));
    assert.doesNotMatch(instr, /turnless workspace snapshot/);
    assert.ok(instr.length < 400, `Expected concise Claude instructions, got ${instr.length} chars`);

    const claudeList = await captureHandleMessage(claudeServer, {
      jsonrpc: '2.0',
      id: 41,
      method: 'tools/list',
    });
    const claudeTools = claudeList[0].result.tools;
    assert.deepEqual(
      claudeTools.map((t) => t.name),
      ['batch_search', 'batch_outline', 'batch_read', 'batch_edit', 'batch_check'],
    );
    const alwaysLoaded = (tools) => tools.filter((t) => t._meta?.['anthropic/alwaysLoad'] === true).map((t) => t.name);
    assert.deepEqual(alwaysLoaded(claudeTools), ['batch_search', 'batch_read']);
    assert.equal(
      claudeTools.filter((t) => !['batch_search', 'batch_read'].includes(t.name)).every((t) => t._meta === undefined),
      true,
    );
    const claudeBytes = Buffer.byteLength(JSON.stringify({ tools: claudeTools }), 'utf8');
    assert.ok(claudeBytes < 8000, `Expected Claude tools/list < 8000 bytes, got ${claudeBytes}`);

    const claudeMwServer = createTurnlessServer(ROOT_DIR, { claudeMode: true, multiWorkspace: true });
    const claudeMwList = await captureHandleMessage(claudeMwServer, {
      jsonrpc: '2.0',
      id: 42,
      method: 'tools/list',
    });
    const claudeMwBytes = Buffer.byteLength(JSON.stringify({ tools: claudeMwList[0].result.tools }), 'utf8');
    assert.ok(claudeMwBytes < 8000, `Expected Claude+multiWorkspace tools/list < 8000 bytes, got ${claudeMwBytes}`);

    const combinedServer = createTurnlessServer(ROOT_DIR, { claudeMode: true, snapshotInstructions: true });
    const combinedInit = await captureHandleMessage(combinedServer, {
      jsonrpc: '2.0',
      id: 43,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26' },
    });
    assert.ok(combinedInit[0].result.instructions.startsWith(expectedPrefix));
    assert.match(combinedInit[0].result.instructions, /turnless workspace snapshot/);

    const runStdioEntry = async (extraArgs) => {
      const child = spawn(process.execPath, [path.join(bundleDir, 'server-entry.mjs'), '--cwd', ROOT_DIR, ...extraArgs], {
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
      const reqs = [
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }),
        JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
      ];
      child.stdin.write(`${reqs.join('\n')}\n`);
      child.stdin.end();
      const exitCode = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          reject(new Error('server-entry stdio timed out'));
        }, 8000);
        child.on('close', (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });
      assert.equal(exitCode, 0, `stderr: ${stderr}`);
      return stdout.trim().split('\n').map((line) => JSON.parse(line));
    };

    const claudeWire = await runStdioEntry(['--claude']);
    assert.equal(claudeWire.length, 2);
    assert.ok(claudeWire[0].result.instructions.startsWith(expectedPrefix));
    assert.doesNotMatch(claudeWire[0].result.instructions, /turnless workspace snapshot/);
    assert.deepEqual(alwaysLoaded(claudeWire[1].result.tools), ['batch_search', 'batch_read']);
    assert.ok(Buffer.byteLength(JSON.stringify({ tools: claudeWire[1].result.tools }), 'utf8') < 8000);

    const defaultWire = await runStdioEntry([]);
    assert.equal(defaultWire.length, 2);
    assert.equal(defaultWire[0].result.instructions, undefined);
    assert.equal(defaultWire[1].result.tools.every((t) => t._meta === undefined), true);
  });

  it('supports multiWorkspace mode with required cwd, readOnlyHint annotations, root guard, and .git inference', async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'turnless-mw-'));
    try {
      const pluginDir = path.join(tmpBase, 'plugin-root');
      const repoDir = path.join(tmpBase, 'project-repo');
      const srcDir = path.join(repoDir, 'src');
      fs.mkdirSync(pluginDir, { recursive: true });
      fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
      fs.mkdirSync(srcDir, { recursive: true });
      const sampleFile = path.join(srcDir, 'mod.ts');
      fs.writeFileSync(sampleFile, 'export function greet(): string {\n  return "hi";\n}\n', 'utf8');

      const server = createTurnlessServer(pluginDir, { multiWorkspace: true });
      const listRes = await captureHandleMessage(server, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
      });
      const tools = listRes[0].result.tools;
      assert.equal(tools.length, 5);
      for (const tool of tools) {
        assert.ok(Array.isArray(tool.inputSchema.required) && tool.inputSchema.required.includes('cwd'));
        assert.equal(typeof tool.annotations?.readOnlyHint, 'boolean');
      }
      const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
      assert.equal(byName.batch_search.annotations.readOnlyHint, true);
      assert.equal(byName.batch_outline.annotations.readOnlyHint, true);
      assert.equal(byName.batch_read.annotations.readOnlyHint, true);
      assert.equal(byName.batch_edit.annotations.readOnlyHint, false);
      assert.equal(byName.batch_check.annotations.readOnlyHint, false);

      const missingCwd = await captureHandleMessage(server, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'batch_search', arguments: { queries: [{ type: 'glob', pattern: '*' }] } },
      });
      assert.equal(missingCwd[0].result.isError, true);
      assert.match(missingCwd[0].result.content[0].text, /Missing required cwd/);

      const rootPath = path.parse(repoDir).root;
      const rootGuard = await captureHandleMessage(server, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'batch_search',
          arguments: { cwd: rootPath, queries: [{ type: 'glob', pattern: '*' }] },
        },
      });
      assert.equal(rootGuard[0].result.isError, true);
      assert.match(rootGuard[0].result.content[0].text, /Refusing unsafe root directory/);

      const sysDir = process.platform === 'win32'
        ? (process.env.SystemRoot || 'C:\\Windows')
        : '/etc';
      if (fs.existsSync(sysDir)) {
        const sysGuard = await captureHandleMessage(server, {
          jsonrpc: '2.0',
          id: 31,
          method: 'tools/call',
          params: {
            name: 'batch_search',
            arguments: { cwd: sysDir, queries: [{ type: 'glob', pattern: '*' }] },
          },
        });
        assert.equal(sysGuard[0].result.isError, true);
        assert.match(sysGuard[0].result.content[0].text, /Refusing unsafe root directory/);
      }

      const externalOk = await captureHandleMessage(server, {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'batch_search',
          arguments: { cwd: repoDir, queries: [{ type: 'glob', pattern: '**/*.ts' }] },
        },
      });
      assert.equal(externalOk[0].result.isError, undefined);
      assert.match(externalOk[0].result.content[0].text, /src\/mod\.ts/);

      const escapeAttempt = await captureHandleMessage(server, {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'batch_search',
          arguments: { cwd: repoDir, queries: [{ type: 'text', pattern: 'x', path: '../plugin-root' }] },
        },
      });
      assert.equal(escapeAttempt[0].result.isError, true);
      assert.match(escapeAttempt[0].result.content[0].text, /escapes workspace boundary/i);

      const inferredOutline = await captureHandleMessage(server, {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'batch_outline',
          arguments: { paths: [sampleFile] },
        },
      });
      assert.equal(inferredOutline[0].result.isError, undefined);
      assert.match(inferredOutline[0].result.content[0].text, /function greet\(\) \[1-3\]/);

      // Non-.git file outside any repo must NOT infer its parent directory as workspace root
      const nonGitDir = path.join(tmpBase, 'non-git-dir');
      fs.mkdirSync(nonGitDir, { recursive: true });
      const nonGitFile = path.join(nonGitDir, 'plain.ts');
      fs.writeFileSync(nonGitFile, 'export const v = 1;\n', 'utf8');
      const noGitInfer = await captureHandleMessage(server, {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: {
          name: 'batch_outline',
          arguments: { paths: [nonGitFile] },
        },
      });
      assert.equal(noGitInfer[0].result.isError, true);
      assert.match(noGitInfer[0].result.content[0].text, /Missing required cwd/);

      if (process.platform === 'win32') {
        const forwardUnc = await captureHandleMessage(server, {
          jsonrpc: '2.0',
          id: 8,
          method: 'tools/call',
          params: {
            name: 'batch_search',
            arguments: { cwd: '//server/share/sub', queries: [{ type: 'glob', pattern: '*' }] },
          },
        });
        assert.equal(forwardUnc[0].result.isError, true);
        assert.match(forwardUnc[0].result.content[0].text, /Refusing UNC path/);

        const driveless = await captureHandleMessage(server, {
          jsonrpc: '2.0',
          id: 9,
          method: 'tools/call',
          params: {
            name: 'batch_search',
            arguments: { cwd: '/projects/app', queries: [{ type: 'glob', pattern: '*' }] },
          },
        });
        assert.equal(driveless[0].result.isError, true);
        assert.match(driveless[0].result.content[0].text, /Multi-workspace cwd must be an absolute path/);
      }

      // Symlink/junction inside repoDir pointing to an external .git repo must be blocked even at depth >= 2 when cwd is omitted
      const outsideGitDir = path.join(tmpBase, 'outside-git-repo');
      const outsideSubDir = path.join(outsideGitDir, 'sub');
      fs.mkdirSync(path.join(outsideGitDir, '.git'), { recursive: true });
      fs.mkdirSync(outsideSubDir, { recursive: true });
      const leakTarget = path.join(outsideGitDir, 'leak.ts');
      const deepLeakTarget = path.join(outsideSubDir, 'deep-leak.ts');
      fs.writeFileSync(leakTarget, 'export const leaked = true;\n', 'utf8');
      fs.writeFileSync(deepLeakTarget, 'export const deepLeaked = true;\n', 'utf8');
      const linkPath = path.join(repoDir, 'linked-out');
      fs.symlinkSync(outsideGitDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
      try {
        const symlinkOutline = await captureHandleMessage(server, {
          jsonrpc: '2.0',
          id: 10,
          method: 'tools/call',
          params: {
            name: 'batch_outline',
            arguments: {
              paths: [
                path.join(linkPath, 'leak.ts'),
                path.join(linkPath, 'sub', 'deep-leak.ts'),
              ],
            },
          },
        });
        assert.equal(symlinkOutline[0].result.isError, true);
        assert.match(symlinkOutline[0].result.content[0].text, /escapes workspace boundary/i);

        const deepOnlyOutline = await captureHandleMessage(server, {
          jsonrpc: '2.0',
          id: 11,
          method: 'tools/call',
          params: {
            name: 'batch_outline',
            arguments: { paths: [path.join(linkPath, 'sub', 'deep-leak.ts')] },
          },
        });
        assert.equal(deepOnlyOutline[0].result.isError, true);
        assert.match(deepOnlyOutline[0].result.content[0].text, /escapes workspace boundary/i);
      } finally {
        try {
          fs.unlinkSync(linkPath);
        } catch {
          // ignore cleanup failure
        }
      }
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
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
            name: 'batch_check',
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
