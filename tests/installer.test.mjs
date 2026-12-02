import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import esbuild from 'esbuild';

const execFileAsync = promisify(execFile);
const ROOT_DIR = path.resolve(import.meta.dirname, '..');

let tempRoot = '';
let tempDistDir = '';
let cliPath = '';

async function runCli(args, { cwd = ROOT_DIR, homeDir } = {}) {
  const env = { ...process.env };
  if (homeDir) {
    env.HOME = homeDir;
    env.USERPROFILE = homeDir;
  }
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [cliPath, ...args], {
      cwd,
      env,
      timeout: 15000,
      windowsHide: true,
    });
    return { exitCode: 0, stdout, stderr };
  } catch (err) {
    return {
      exitCode: typeof err.code === 'number' ? err.code : 1,
      stdout: err.stdout ?? '',
      stderr: err.stderr ?? '',
    };
  }
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

describe('turnless installer, CLI, hooks, and host adapters', () => {
  before(async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'turnless-installer-test-'));
    tempDistDir = path.join(tempRoot, 'dist');
    fs.mkdirSync(tempDistDir, { recursive: true });
    cliPath = path.join(tempDistDir, 'cli.mjs');

    const shared = {
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      logLevel: 'silent',
    };

    const targets = [
      {
        entryPoints: [path.join(ROOT_DIR, 'src/cli.ts')],
        outfile: cliPath,
        banner: { js: '#!/usr/bin/env node' },
      },
      {
        entryPoints: [path.join(ROOT_DIR, 'src/server-entry.ts')],
        outfile: path.join(tempDistDir, 'server.mjs'),
        banner: { js: '#!/usr/bin/env node' },
      },
      {
        entryPoints: [path.join(ROOT_DIR, 'src/hooks/claude-session-start.ts')],
        outfile: path.join(tempDistDir, 'claude-session-start.mjs'),
      },
      {
        entryPoints: [path.join(ROOT_DIR, 'src/hooks/cursor-session-start.ts')],
        outfile: path.join(tempDistDir, 'cursor-session-start.mjs'),
      },
      {
        entryPoints: [path.join(ROOT_DIR, 'src/snapshot/snapshot.ts')],
        outfile: path.join(tempDistDir, 'snapshot-lib.mjs'),
      },
    ];

    for (const target of targets) {
      await esbuild.build({ ...shared, ...target });
    }
  });

  after(() => {
    if (tempRoot && fs.existsSync(tempRoot)) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('validates static claude-plugin JSON files', () => {
    const pluginJson = readJson(path.join(ROOT_DIR, 'claude-plugin/.claude-plugin/plugin.json'));
    const mcpJson = readJson(path.join(ROOT_DIR, 'claude-plugin/.mcp.json'));
    const hooksJson = readJson(path.join(ROOT_DIR, 'claude-plugin/hooks/hooks.json'));

    assert.equal(pluginJson.name, 'turnless');
    assert.equal(mcpJson.mcpServers.turnless.command, 'node');
    assert.ok(Array.isArray(hooksJson.hooks.SessionStart));
    assert.equal(hooksJson.hooks.SessionStart.length, 1);
  });

  it('supports CLI --version, --help, snapshot, and fails cleanly on invalid arguments', async () => {
    const ver = await runCli(['--version']);
    assert.equal(ver.exitCode, 0);
    assert.equal(ver.stdout.trim(), '0.1.0');

    const help = await runCli(['--help']);
    assert.equal(help.exitCode, 0);
    assert.match(help.stdout, /turnless install/);

    const snap = await runCli(['snapshot', '--cwd', ROOT_DIR]);
    assert.equal(snap.exitCode, 0);
    assert.match(snap.stdout, /turnless workspace snapshot/);

    const badHost = await runCli(['install', '--host', 'unknown']);
    assert.notEqual(badHost.exitCode, 0);
    assert.match(badHost.stderr, /Invalid or missing --host/);
  });

  it('claude: dry-run, install, doctor, idempotent re-install, and uninstall preserve user config', async () => {
    const homeDir = path.join(tempRoot, 'home-claude');
    const claudeJsonPath = path.join(homeDir, '.claude.json');
    const settingsPath = path.join(homeDir, '.claude', 'settings.json');
    const rulesPath = path.join(homeDir, '.claude', 'rules', 'turnless.md');

    const initialClaudeJson = {
      theme: 'dark',
      mcpServers: {
        'my-existing-mcp': { type: 'stdio', command: 'echo', args: ['hi'] },
      },
    };
    const initialSettings = {
      env: { KEEP_ME: '1' },
      hooks: {
        SessionStart: [
          {
            matcher: '*',
            hooks: [{ type: 'command', command: 'echo existing-hook' }],
          },
        ],
      },
    };
    writeJson(claudeJsonPath, initialClaudeJson);
    writeJson(settingsPath, initialSettings);

    // Dry-run must not alter files or create backups
    const dry = await runCli(['install', '--host', 'claude', '--dry-run', '--json'], { homeDir });
    assert.equal(dry.exitCode, 0);
    assert.deepEqual(readJson(claudeJsonPath), initialClaudeJson);
    assert.equal(fs.existsSync(`${claudeJsonPath}.bak-turnless`), false);
    assert.equal(fs.existsSync(rulesPath), false);

    // Doctor before install must fail
    const preDoctor = await runCli(['doctor', '--host', 'claude', '--json'], { homeDir });
    assert.equal(preDoctor.exitCode, 1);

    // Install
    const inst1 = await runCli(['install', '--host', 'claude', '--json'], { homeDir });
    assert.equal(inst1.exitCode, 0);
    const inst1Data = JSON.parse(inst1.stdout);
    assert.equal(inst1Data.host, 'claude');

    // Backups created with original contents
    assert.deepEqual(readJson(`${claudeJsonPath}.bak-turnless`), initialClaudeJson);
    assert.deepEqual(readJson(`${settingsPath}.bak-turnless`), initialSettings);

    // Rules header check
    const rulesText = fs.readFileSync(rulesPath, 'utf8');
    assert.ok(rulesText.startsWith('<!-- managed-by: turnless -->'));
    assert.match(rulesText, /batch_search/);

    // Doctor must pass
    const doc = await runCli(['doctor', '--host', 'claude', '--json'], { homeDir });
    assert.equal(doc.exitCode, 0, doc.stdout);
    const docData = JSON.parse(doc.stdout);
    assert.equal(docData.ok, true);
    assert.ok(docData.checks.every((c) => c.ok));

    // Idempotent second install
    const inst2 = await runCli(['install', '--host', 'claude', '--json'], { homeDir });
    assert.equal(inst2.exitCode, 0);

    const mergedClaude = readJson(claudeJsonPath);
    assert.deepEqual(mergedClaude.mcpServers['my-existing-mcp'], initialClaudeJson.mcpServers['my-existing-mcp']);
    assert.ok(mergedClaude.mcpServers.turnless);
    assert.equal(mergedClaude.theme, 'dark');

    const mergedSettings = readJson(settingsPath);
    assert.equal(mergedSettings.hooks.SessionStart.length, 2);
    const turnlessGroups = mergedSettings.hooks.SessionStart.filter((g) =>
      g.hooks.some((h) => h.command.includes('turnless')),
    );
    assert.equal(turnlessGroups.length, 1);

    // Backup preserved from first run
    assert.deepEqual(readJson(`${claudeJsonPath}.bak-turnless`), initialClaudeJson);

    // Uninstall
    const uninst = await runCli(['uninstall', '--host', 'claude', '--json'], { homeDir });
    assert.equal(uninst.exitCode, 0);

    const afterClaude = readJson(claudeJsonPath);
    assert.deepEqual(afterClaude.mcpServers['my-existing-mcp'], initialClaudeJson.mcpServers['my-existing-mcp']);
    assert.equal(afterClaude.mcpServers.turnless, undefined);

    const afterSettings = readJson(settingsPath);
    assert.equal(afterSettings.hooks.SessionStart.length, 1);
    assert.equal(afterSettings.hooks.SessionStart[0].hooks[0].command, 'echo existing-hook');
    assert.equal(fs.existsSync(rulesPath), false);
    assert.equal(fs.existsSync(path.join(homeDir, '.turnless', 'hosts', 'claude')), false);
  });

  it('cursor: install, doctor, idempotent re-install, and uninstall preserve user config', async () => {
    const homeDir = path.join(tempRoot, 'home-cursor');
    const mcpPath = path.join(homeDir, '.cursor', 'mcp.json');
    const hooksPath = path.join(homeDir, '.cursor', 'hooks.json');
    const rulesPath = path.join(homeDir, '.cursor', 'rules', 'turnless.mdc');

    const initialMcp = {
      mcpServers: {
        'my-existing-mcp': { command: 'node', args: ['existing.mjs'] },
      },
    };
    const initialHooks = {
      version: 1,
      hooks: {
        sessionStart: [{ command: 'echo existing-hook' }],
        stop: [{ command: 'echo keep-stop' }],
      },
    };
    writeJson(mcpPath, initialMcp);
    writeJson(hooksPath, initialHooks);

    const inst1 = await runCli(['install', '--host', 'cursor', '--json'], { homeDir });
    assert.equal(inst1.exitCode, 0);

    const rulesText = fs.readFileSync(rulesPath, 'utf8');
    assert.ok(rulesText.startsWith('---\ndescription: "turnless MCP tool routing rules"\nalwaysApply: true\n---'));

    const doc = await runCli(['doctor', '--host', 'cursor', '--json'], { homeDir });
    assert.equal(doc.exitCode, 0, doc.stdout);
    const docData = JSON.parse(doc.stdout);
    assert.equal(docData.ok, true);

    // Idempotent second install
    const inst2 = await runCli(['install', '--host', 'cursor', '--json'], { homeDir });
    assert.equal(inst2.exitCode, 0);

    const mergedHooks = readJson(hooksPath);
    assert.equal(mergedHooks.hooks.sessionStart.length, 2);
    assert.equal(mergedHooks.hooks.stop.length, 1);

    const mergedMcp = readJson(mcpPath);
    assert.deepEqual(mergedMcp.mcpServers['my-existing-mcp'], initialMcp.mcpServers['my-existing-mcp']);
    assert.ok(mergedMcp.mcpServers.turnless);

    // Uninstall
    const uninst = await runCli(['uninstall', '--host', 'cursor', '--json'], { homeDir });
    assert.equal(uninst.exitCode, 0);

    const afterMcp = readJson(mcpPath);
    assert.deepEqual(afterMcp.mcpServers['my-existing-mcp'], initialMcp.mcpServers['my-existing-mcp']);
    assert.equal(afterMcp.mcpServers.turnless, undefined);

    const afterHooks = readJson(hooksPath);
    assert.deepEqual(afterHooks.hooks.sessionStart, [{ command: 'echo existing-hook' }]);
    assert.deepEqual(afterHooks.hooks.stop, [{ command: 'echo keep-stop' }]);
    assert.equal(fs.existsSync(rulesPath), false);
    assert.equal(fs.existsSync(path.join(homeDir, '.turnless', 'hosts', 'cursor')), false);
  });

  it('omp: install, doctor, idempotent re-install, and uninstall preserve user config', async () => {
    const homeDir = path.join(tempRoot, 'home-omp');
    const mcpPath = path.join(homeDir, '.omp', 'agent', 'mcp.json');
    const extPath = path.join(homeDir, '.omp', 'agent', 'extensions', 'turnless-snapshot.js');
    const rulesPath = path.join(homeDir, '.omp', 'agent', 'rules', 'turnless.md');

    const initialMcp = {
      mcpServers: {
        'my-existing-mcp': { type: 'stdio', command: 'node', args: ['existing.mjs'] },
      },
    };
    writeJson(mcpPath, initialMcp);

    const inst1 = await runCli(['install', '--host', 'omp', '--json'], { homeDir });
    assert.equal(inst1.exitCode, 0);

    const rulesText = fs.readFileSync(rulesPath, 'utf8');
    assert.ok(rulesText.startsWith('---\ndescription: "turnless MCP tool routing rules"\nalwaysApply: true\n---'));
    assert.equal(fs.existsSync(extPath), true);

    const doc = await runCli(['doctor', '--host', 'omp', '--json'], { homeDir });
    assert.equal(doc.exitCode, 0, doc.stdout);
    const docData = JSON.parse(doc.stdout);
    assert.equal(docData.ok, true);

    // Idempotent second install
    const inst2 = await runCli(['install', '--host', 'omp', '--json'], { homeDir });
    assert.equal(inst2.exitCode, 0);

    const mergedMcp = readJson(mcpPath);
    assert.deepEqual(mergedMcp.mcpServers['my-existing-mcp'], initialMcp.mcpServers['my-existing-mcp']);
    assert.ok(mergedMcp.mcpServers.turnless);

    // Uninstall
    const uninst = await runCli(['uninstall', '--host', 'omp', '--json'], { homeDir });
    assert.equal(uninst.exitCode, 0);

    const afterMcp = readJson(mcpPath);
    assert.deepEqual(afterMcp.mcpServers['my-existing-mcp'], initialMcp.mcpServers['my-existing-mcp']);
    assert.equal(afterMcp.mcpServers.turnless, undefined);
    assert.equal(fs.existsSync(extPath), false);
    assert.equal(fs.existsSync(rulesPath), false);
    assert.equal(fs.existsSync(path.join(homeDir, '.turnless', 'hosts', 'omp')), false);
  });

  it('supports project scope for claude and cursor and fail-open hooks on malformed stdin', async () => {
    const homeDir = path.join(tempRoot, 'home-project-scope');
    const projectDir = path.join(tempRoot, 'project-workspace');
    fs.mkdirSync(projectDir, { recursive: true });

    const claudeInst = await runCli(
      ['install', '--host', 'claude', '--scope', 'project', '--cwd', projectDir, '--json'],
      { homeDir, cwd: projectDir },
    );
    assert.equal(claudeInst.exitCode, 0);
    assert.equal(fs.existsSync(path.join(projectDir, '.mcp.json')), true);
    assert.equal(fs.existsSync(path.join(projectDir, '.claude', 'settings.json')), true);
    assert.equal(fs.existsSync(path.join(projectDir, '.claude', 'rules', 'turnless.md')), true);

    const claudeDoc = await runCli(
      ['doctor', '--host', 'claude', '--scope', 'project', '--cwd', projectDir, '--json'],
      { homeDir, cwd: projectDir },
    );
    assert.equal(claudeDoc.exitCode, 0, claudeDoc.stdout);

    const cursorInst = await runCli(
      ['install', '--host', 'cursor', '--scope', 'project', '--cwd', projectDir, '--json'],
      { homeDir, cwd: projectDir },
    );
    assert.equal(cursorInst.exitCode, 0);
    assert.equal(fs.existsSync(path.join(projectDir, '.cursor', 'mcp.json')), true);
    assert.equal(fs.existsSync(path.join(projectDir, '.cursor', 'hooks.json')), true);
    assert.equal(fs.existsSync(path.join(projectDir, '.cursor', 'rules', 'turnless.mdc')), true);

    // Verify hooks fail-open (exit 0 with valid JSON) on malformed stdin
    for (const [hookFile, expectedKey] of [
      ['claude-session-start.mjs', 'hookSpecificOutput'],
      ['cursor-session-start.mjs', 'additional_context'],
    ]) {
      const hookPath = path.join(tempDistDir, hookFile);
      const { exitCode, stdout } = await new Promise((resolve) => {
        const child = execFile(process.execPath, [hookPath], { cwd: projectDir, timeout: 5000 }, (err, out) => {
          resolve({ exitCode: err ? 1 : 0, stdout: out });
        });
        child.stdin.write('{not valid json');
        child.stdin.end();
      });
      assert.equal(exitCode, 0);
      const parsed = JSON.parse(stdout.trim());
      assert.ok(expectedKey in parsed);
    }
  });
});
