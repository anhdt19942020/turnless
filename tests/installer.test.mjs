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

async function runCli(args, { cwd = ROOT_DIR, homeDir, extraEnv } = {}) {
  const env = { ...process.env };
  if (homeDir) {
    env.HOME = homeDir;
    env.USERPROFILE = homeDir;
    delete env.CODEX_HOME;
    delete env.DSH_HOME;
  }
  if (extraEnv) {
    Object.assign(env, extraEnv);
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
        entryPoints: [path.join(ROOT_DIR, 'src/hooks/antigravity-session-start.ts')],
        outfile: path.join(tempDistDir, 'antigravity-session-start.mjs'),
      },
      {
        entryPoints: [path.join(ROOT_DIR, 'src/hooks/codex-session-start.ts')],
        outfile: path.join(tempDistDir, 'codex-session-start.mjs'),
      },
      {
        entryPoints: [path.join(ROOT_DIR, 'src/hooks/gemini-session-start.ts')],
        outfile: path.join(tempDistDir, 'gemini-session-start.mjs'),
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

  it('validates static claude-plugin JSON files', async () => {
    const pluginJson = readJson(path.join(ROOT_DIR, 'claude-plugin/.claude-plugin/plugin.json'));
    const mcpJson = readJson(path.join(ROOT_DIR, 'claude-plugin/.mcp.json'));
    const hooksJson = readJson(path.join(ROOT_DIR, 'claude-plugin/hooks/hooks.json'));

    assert.equal(pluginJson.name, 'turnless');
    assert.equal(mcpJson.mcpServers.turnless.command, 'node');
    assert.deepEqual(mcpJson.mcpServers.turnless.args, ['${CLAUDE_PLUGIN_ROOT}/../dist/server.mjs', '--claude']);
    assert.ok(Array.isArray(hooksJson.hooks.SessionStart));
    assert.equal(hooksJson.hooks.SessionStart.length, 1);

    const serverPath = path.join(tempDistDir, 'server.mjs');
    const { stdout } = await new Promise((resolve, reject) => {
      const child = execFile(process.execPath, [serverPath, '--claude', '--cwd', ROOT_DIR], { timeout: 5000 }, (err, out) => {
        if (err) reject(err);
        else resolve({ stdout: out });
      });
      const reqs = [
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }),
        JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
      ];
      child.stdin.write(`${reqs.join('\n')}\n`);
      child.stdin.end();
    });
    const responses = stdout.trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(responses[0].result.instructions.startsWith('For 2+ independent searches, use one `batch_search` call with `queries[]` instead of separate Grep, Glob, or shell searches.'));
    assert.deepEqual(
      responses[1].result.tools.filter((t) => t._meta?.['anthropic/alwaysLoad'] === true).map((t) => t.name),
      ['batch_search', 'batch_read'],
    );
  });

  it('supports CLI --version, --help, snapshot, and fails cleanly on invalid arguments', async () => {
    const ver = await runCli(['--version']);
    assert.equal(ver.exitCode, 0);
    assert.equal(ver.stdout.trim(), '0.2.3');

    const help = await runCli(['--help']);
    assert.equal(help.exitCode, 0);
    assert.match(help.stdout, /turnless install/);
    assert.match(help.stdout, /antigravity.*codex.*deepseek.*gemini.*opencode/);

    const snap = await runCli(['snapshot', '--cwd', ROOT_DIR]);
    assert.equal(snap.exitCode, 0);
    assert.match(snap.stdout, /turnless workspace snapshot/);

    const badHost = await runCli(['install', '--host', 'unknown']);
    assert.notEqual(badHost.exitCode, 0);
    assert.match(badHost.stderr, /Invalid or missing --host/);
    assert.match(badHost.stderr, /antigravity/);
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
    assert.ok(mergedClaude.mcpServers.turnless.args.includes('--claude'));
    assert.equal(mergedClaude.mcpServers.turnless.alwaysLoad, undefined);
    assert.equal(mergedClaude.theme, 'dark');

    const generatedPluginMcp = readJson(path.join(homeDir, '.turnless', 'hosts', 'claude', 'plugin', '.mcp.json'));
    assert.ok(generatedPluginMcp.mcpServers.turnless.args.includes('--claude'));

    // Preserve user opt-out fields on mcpServers.turnless across re-install
    writeJson(claudeJsonPath, {
      ...mergedClaude,
      mcpServers: {
        ...mergedClaude.mcpServers,
        turnless: {
          ...mergedClaude.mcpServers.turnless,
          alwaysLoad: false,
          disabled: false,
        },
      },
    });
    const instOptOut = await runCli(['install', '--host', 'claude', '--json'], { homeDir });
    assert.equal(instOptOut.exitCode, 0);
    const preservedClaude = readJson(claudeJsonPath);
    assert.equal(preservedClaude.mcpServers.turnless.alwaysLoad, false);
    assert.equal(preservedClaude.mcpServers.turnless.disabled, false);
    assert.ok(preservedClaude.mcpServers.turnless.args.includes('--claude'));

    // Doctor must fail when --claude is removed from mcpServers.turnless.args
    writeJson(claudeJsonPath, {
      ...preservedClaude,
      mcpServers: {
        ...preservedClaude.mcpServers,
        turnless: {
          ...preservedClaude.mcpServers.turnless,
          args: [preservedClaude.mcpServers.turnless.args[0]],
        },
      },
    });
    const missingFlagDoc = await runCli(['doctor', '--host', 'claude', '--json'], { homeDir });
    assert.equal(missingFlagDoc.exitCode, 1);
    assert.equal(JSON.parse(missingFlagDoc.stdout).ok, false);

    // Restore clean install before testing uninstall
    const instRestore = await runCli(['install', '--host', 'claude', '--json'], { homeDir });
    assert.equal(instRestore.exitCode, 0);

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
    assert.ok(!rulesText.includes('OMP tool-command syntax'));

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
    // OMP calls MCP tools as shell commands; the rules must teach `-j` syntax and JSON-escaped regex.
    assert.match(rulesText, /do not run `--help` first/);
    const jsonExamples = [...rulesText.matchAll(/`(\{"queries".*?\})`/g)].map((m) => JSON.parse(m[1]));
    assert.equal(jsonExamples.length, 1);
    assert.equal(jsonExamples[0].queries[0].pattern, "it\\('");
    const inlineJson = /-j '(\{.*?\})'/.exec(rulesText);
    assert.ok(inlineJson);
    assert.equal(JSON.parse(inlineJson[1]).queries.length, 2);
    assert.ok(rulesText.includes('"pattern":"createVerdict\\\\("'));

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

    const cursorDoc = await runCli(
      ['doctor', '--host', 'cursor', '--scope', 'project', '--cwd', projectDir, '--json'],
      { homeDir, cwd: projectDir },
    );
    assert.equal(cursorDoc.exitCode, 0, cursorDoc.stdout);

    const claudeUninst = await runCli(
      ['uninstall', '--host', 'claude', '--scope', 'project', '--cwd', projectDir, '--json'],
      { homeDir, cwd: projectDir },
    );
    assert.equal(claudeUninst.exitCode, 0);
    const claudeProjMcp = readJson(path.join(projectDir, '.mcp.json'));
    assert.equal(claudeProjMcp.mcpServers, undefined);
    assert.equal(fs.existsSync(path.join(projectDir, '.claude', 'rules', 'turnless.md')), false);

    const cursorUninst = await runCli(
      ['uninstall', '--host', 'cursor', '--scope', 'project', '--cwd', projectDir, '--json'],
      { homeDir, cwd: projectDir },
    );
    assert.equal(cursorUninst.exitCode, 0);
    const cursorProjMcp = readJson(path.join(projectDir, '.cursor', 'mcp.json'));
    assert.equal(cursorProjMcp.mcpServers, undefined);
    assert.equal(fs.existsSync(path.join(projectDir, '.cursor', 'rules', 'turnless.mdc')), false);

    // Verify hooks fail-open (exit 0 with valid output) on malformed stdin
    for (const [hookFile, expectedPattern] of [
      ['claude-session-start.mjs', /hookSpecificOutput/],
      ['cursor-session-start.mjs', /additional_context/],
      ['antigravity-session-start.mjs', /injectSteps/],
      ['codex-session-start.mjs', /turnless workspace snapshot/],
      ['gemini-session-start.mjs', /hookSpecificOutput/],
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
      assert.match(stdout.trim(), expectedPattern);
    }
  });

  it('antigravity (and alias agy): dry-run, install, doctor, idempotent re-install, uninstall in user & project scopes', async () => {
    const homeDir = path.join(tempRoot, 'home-agy');
    const projectDir = path.join(tempRoot, 'proj-agy');
    fs.mkdirSync(projectDir, { recursive: true });

    const dry = await runCli(['install', '--host', 'agy', '--dry-run', '--json'], { homeDir });
    assert.equal(dry.exitCode, 0);
    const pluginDir = path.join(homeDir, '.gemini', 'config', 'plugins', 'turnless');
    assert.equal(fs.existsSync(pluginDir), false);

    const inst1 = await runCli(['install', '--host', 'antigravity', '--json'], { homeDir });
    assert.equal(inst1.exitCode, 0);
    assert.equal(JSON.parse(inst1.stdout).host, 'antigravity');
    assert.equal(readJson(path.join(pluginDir, 'plugin.json')).name, 'turnless');
    const userMcp = readJson(path.join(pluginDir, 'mcp_config.json'));
    assert.ok(userMcp.mcpServers.turnless.args.includes('--multi-workspace'));
    for (const toolName of ['batch_search', 'batch_outline', 'batch_read', 'batch_edit', 'batch_check']) {
      assert.equal(userMcp.mcpServers.turnless.tools[toolName].eager, true);
    }
    assert.ok(Array.isArray(readJson(path.join(pluginDir, 'hooks.json'))['turnless-snapshot'].SessionStart));
    assert.match(fs.readFileSync(path.join(pluginDir, 'rules', 'AGENTS.md'), 'utf8'), /batch_read/);
    assert.match(fs.readFileSync(path.join(pluginDir, 'rules', 'AGENTS.md'), 'utf8'), /--multi-workspace|multi-workspace/i);

    const doc = await runCli(['doctor', '--host', 'agy', '--json'], { homeDir });
    assert.equal(doc.exitCode, 0, doc.stdout);
    assert.equal(JSON.parse(doc.stdout).ok, true);

    const inst2 = await runCli(['install', '--host', 'agy', '--json'], { homeDir });
    assert.equal(inst2.exitCode, 0);

    const uninst = await runCli(['uninstall', '--host', 'antigravity', '--json'], { homeDir });
    assert.equal(uninst.exitCode, 0);
    assert.equal(fs.existsSync(pluginDir), false);
    assert.equal(fs.existsSync(path.join(homeDir, '.turnless', 'hosts', 'antigravity')), false);

    const projInst = await runCli(
      ['install', '--host', 'agy', '--scope', 'project', '--cwd', projectDir, '--json'],
      { homeDir, cwd: projectDir },
    );
    assert.equal(projInst.exitCode, 0);
    const projPluginDir = path.join(projectDir, '.agents', 'plugins', 'turnless');
    assert.equal(fs.existsSync(path.join(projPluginDir, 'plugin.json')), true);
    const projMcp = readJson(path.join(projPluginDir, 'mcp_config.json'));
    assert.equal(projMcp.mcpServers.turnless.args.includes('--cwd'), true);
    assert.equal(projMcp.mcpServers.turnless.args.includes(projectDir), true);
    assert.equal(projMcp.mcpServers.turnless.args.includes('--multi-workspace'), false);
    assert.equal(projMcp.mcpServers.turnless.tools.batch_search.eager, true);

    const projDoc = await runCli(
      ['doctor', '--host', 'antigravity', '--scope', 'project', '--cwd', projectDir, '--json'],
      { homeDir, cwd: projectDir },
    );
    assert.equal(projDoc.exitCode, 0, projDoc.stdout);

    // Doctor must fail when --cwd points to a mismatched directory
    const origProjMcp = readJson(path.join(projPluginDir, 'mcp_config.json'));
    writeJson(path.join(projPluginDir, 'mcp_config.json'), {
      mcpServers: {
        turnless: {
          ...origProjMcp.mcpServers.turnless,
          args: [origProjMcp.mcpServers.turnless.args[0], '--cwd', path.join(projectDir, 'wrong-dir')],
        },
      },
    });
    const wrongCwdDoc = await runCli(
      ['doctor', '--host', 'antigravity', '--scope', 'project', '--cwd', projectDir, '--json'],
      { homeDir, cwd: projectDir },
    );
    assert.equal(wrongCwdDoc.exitCode, 1);
    assert.equal(JSON.parse(wrongCwdDoc.stdout).ok, false);

    const projUninst = await runCli(
      ['uninstall', '--host', 'agy', '--scope', 'project', '--cwd', projectDir, '--json'],
      { homeDir, cwd: projectDir },
    );
    assert.equal(projUninst.exitCode, 0);
    assert.equal(fs.existsSync(path.join(projectDir, '.agents', 'plugins', 'turnless')), false);
  });

  it('codex: dry-run, install, doctor, idempotent re-install, and uninstall preserve user config', async () => {
    const homeDir = path.join(tempRoot, 'home-codex');
    const projectDir = path.join(tempRoot, 'proj-codex');
    fs.mkdirSync(projectDir, { recursive: true });

    const tomlPath = path.join(homeDir, '.codex', 'config.toml');
    const hooksPath = path.join(homeDir, '.codex', 'hooks.json');
    const rulesPath = path.join(homeDir, '.codex', 'AGENTS.md');
    const initialToml = '# User Codex config\nmodel = "gpt-5.2"\n\n[mcp_servers.keep]\ncommand = "echo"\n';
    const initialRules = '# User Codex rules\nKeep this.\n';
    fs.mkdirSync(path.dirname(tomlPath), { recursive: true });
    fs.writeFileSync(tomlPath, initialToml, 'utf8');
    fs.writeFileSync(rulesPath, initialRules, 'utf8');
    writeJson(hooksPath, { hooks: { SessionStart: [{ matcher: 'startup', hooks: [{ type: 'command', command: 'echo keep' }] }] } });

    const dry = await runCli(['install', '--host', 'codex', '--dry-run', '--json'], { homeDir });
    assert.equal(dry.exitCode, 0);
    assert.equal(fs.readFileSync(tomlPath, 'utf8'), initialToml);

    const inst1 = await runCli(['install', '--host', 'codex', '--json'], { homeDir });
    assert.equal(inst1.exitCode, 0);
    assert.match(fs.readFileSync(tomlPath, 'utf8'), /\[mcp_servers\.turnless\]/);
    assert.match(fs.readFileSync(rulesPath, 'utf8'), /<!-- turnless:start -->/);

    const doc = await runCli(['doctor', '--host', 'codex', '--json'], { homeDir });
    assert.equal(doc.exitCode, 0, doc.stdout);
    assert.equal(JSON.parse(doc.stdout).ok, true);

    const inst2 = await runCli(['install', '--host', 'codex', '--json'], { homeDir });
    assert.equal(inst2.exitCode, 0);
    assert.equal((fs.readFileSync(tomlPath, 'utf8').match(/\[mcp_servers\.turnless\]/g) ?? []).length, 1);

    const uninst = await runCli(['uninstall', '--host', 'codex', '--json'], { homeDir });
    assert.equal(uninst.exitCode, 0);
    assert.equal(fs.readFileSync(tomlPath, 'utf8'), initialToml);
    assert.equal(fs.readFileSync(rulesPath, 'utf8'), initialRules);
    assert.equal(readJson(hooksPath).hooks.SessionStart.length, 1);

    // Project scope
    const projInst = await runCli(
      ['install', '--host', 'codex', '--scope', 'project', '--cwd', projectDir, '--json'],
      { homeDir, cwd: projectDir },
    );
    assert.equal(projInst.exitCode, 0);
    const projDoc = await runCli(
      ['doctor', '--host', 'codex', '--scope', 'project', '--cwd', projectDir, '--json'],
      { homeDir, cwd: projectDir },
    );
    assert.equal(projDoc.exitCode, 0, projDoc.stdout);
    const projUninst = await runCli(
      ['uninstall', '--host', 'codex', '--scope', 'project', '--cwd', projectDir, '--json'],
      { homeDir, cwd: projectDir },
    );
    assert.equal(projUninst.exitCode, 0);
    assert.equal(fs.existsSync(path.join(projectDir, '.codex', 'config.toml')), false);
    assert.equal(fs.existsSync(path.join(projectDir, '.codex', 'config.toml.bak-turnless')), false);
    assert.equal(fs.existsSync(path.join(projectDir, 'AGENTS.md')), false);
    assert.equal(fs.existsSync(path.join(projectDir, 'AGENTS.md.bak-turnless')), false);
  });

  it('gemini: dry-run, install, doctor, idempotent re-install, and uninstall preserve user config', async () => {
    const homeDir = path.join(tempRoot, 'home-gemini');
    const projectDir = path.join(tempRoot, 'proj-gemini');
    fs.mkdirSync(projectDir, { recursive: true });

    const settingsPath = path.join(homeDir, '.gemini', 'settings.json');
    const rulesPath = path.join(homeDir, '.gemini', 'GEMINI.md');
    writeJson(settingsPath, { mcpServers: { existing: { command: 'echo' } }, hooks: { BeforeTool: [] } });
    fs.writeFileSync(rulesPath, '# Existing Gemini rules\n', 'utf8');

    const dry = await runCli(['install', '--host', 'gemini', '--dry-run', '--json'], { homeDir });
    assert.equal(dry.exitCode, 0);
    assert.equal(readJson(settingsPath).mcpServers.turnless, undefined);

    const inst1 = await runCli(['install', '--host', 'gemini', '--json'], { homeDir });
    assert.equal(inst1.exitCode, 0);

    const doc = await runCli(['doctor', '--host', 'gemini', '--json'], { homeDir });
    assert.equal(doc.exitCode, 0, doc.stdout);
    assert.equal(JSON.parse(doc.stdout).ok, true);

    const inst2 = await runCli(['install', '--host', 'gemini', '--json'], { homeDir });
    assert.equal(inst2.exitCode, 0);
    assert.equal(readJson(settingsPath).hooks.SessionStart.length, 1);

    const uninst = await runCli(['uninstall', '--host', 'gemini', '--json'], { homeDir });
    assert.equal(uninst.exitCode, 0);
    assert.equal(readJson(settingsPath).mcpServers.turnless, undefined);
    assert.ok(readJson(settingsPath).mcpServers.existing);
    assert.equal(readJson(settingsPath).hooks.SessionStart, undefined);
    assert.equal(fs.readFileSync(rulesPath, 'utf8'), '# Existing Gemini rules\n');

    // Project scope
    const projInst = await runCli(
      ['install', '--host', 'gemini', '--scope', 'project', '--cwd', projectDir, '--json'],
      { homeDir, cwd: projectDir },
    );
    assert.equal(projInst.exitCode, 0);
    const projDoc = await runCli(
      ['doctor', '--host', 'gemini', '--scope', 'project', '--cwd', projectDir, '--json'],
      { homeDir, cwd: projectDir },
    );
    assert.equal(projDoc.exitCode, 0, projDoc.stdout);
    const projUninst = await runCli(
      ['uninstall', '--host', 'gemini', '--scope', 'project', '--cwd', projectDir, '--json'],
      { homeDir, cwd: projectDir },
    );
    assert.equal(projUninst.exitCode, 0);
    assert.equal(fs.existsSync(path.join(projectDir, 'GEMINI.md')), false);
    assert.equal(fs.existsSync(path.join(projectDir, 'GEMINI.md.bak-turnless')), false);
  });

  it('opencode: dry-run, install, doctor, idempotent re-install, and uninstall preserve user config', async () => {
    const homeDir = path.join(tempRoot, 'home-opencode');
    const projectDir = path.join(tempRoot, 'proj-opencode');
    fs.mkdirSync(projectDir, { recursive: true });

    const cfgPath = path.join(homeDir, '.config', 'opencode', 'opencode.json');
    const rulesPath = path.join(homeDir, '.config', 'opencode', 'AGENTS.md');
    writeJson(cfgPath, {
      $schema: 'https://opencode.ai/config.json',
      mcp: { servers: { other: { type: 'local', command: ['echo'] } } },
    });
    fs.writeFileSync(rulesPath, '# Existing OpenCode rules\n', 'utf8');

    const dry = await runCli(['install', '--host', 'opencode', '--dry-run', '--json'], { homeDir });
    assert.equal(dry.exitCode, 0);
    assert.equal(readJson(cfgPath).mcp.servers.turnless, undefined);

    const inst1 = await runCli(['install', '--host', 'opencode', '--json'], { homeDir });
    assert.equal(inst1.exitCode, 0);
    assert.equal(readJson(cfgPath).mcp.servers.turnless.type, 'local');
    assert.ok(Array.isArray(readJson(cfgPath).mcp.servers.turnless.command));

    const doc = await runCli(['doctor', '--host', 'opencode', '--json'], { homeDir });
    assert.equal(doc.exitCode, 0, doc.stdout);
    assert.equal(JSON.parse(doc.stdout).ok, true);

    const inst2 = await runCli(['install', '--host', 'opencode', '--json'], { homeDir });
    assert.equal(inst2.exitCode, 0);

    const uninst = await runCli(['uninstall', '--host', 'opencode', '--json'], { homeDir });
    assert.equal(uninst.exitCode, 0);
    assert.equal(readJson(cfgPath).mcp.servers.turnless, undefined);
    assert.ok(readJson(cfgPath).mcp.servers.other);
    assert.equal(fs.readFileSync(rulesPath, 'utf8'), '# Existing OpenCode rules\n');

    // Project scope
    const projInst = await runCli(
      ['install', '--host', 'opencode', '--scope', 'project', '--cwd', projectDir, '--json'],
      { homeDir, cwd: projectDir },
    );
    assert.equal(projInst.exitCode, 0);
    const projDoc = await runCli(
      ['doctor', '--host', 'opencode', '--scope', 'project', '--cwd', projectDir, '--json'],
      { homeDir, cwd: projectDir },
    );
    assert.equal(projDoc.exitCode, 0, projDoc.stdout);
    const projUninst = await runCli(
      ['uninstall', '--host', 'opencode', '--scope', 'project', '--cwd', projectDir, '--json'],
      { homeDir, cwd: projectDir },
    );
    assert.equal(projUninst.exitCode, 0);
    assert.equal(fs.existsSync(path.join(projectDir, '.opencode', 'plugins', 'turnless-snapshot.js')), false);
  });

  it('deepseek (and alias dsh): dry-run, install, doctor, idempotent re-install, and uninstall preserve user config', async () => {
    const homeDir = path.join(tempRoot, 'home-dsh');
    const projectDir = path.join(tempRoot, 'proj-dsh');
    fs.mkdirSync(projectDir, { recursive: true });

    const patchPath = path.join(homeDir, '.dsh', 'cordis.patch.yml');
    const rulesPath = path.join(homeDir, '.dsh', 'AGENTS.md');
    const initialPatch = '# User dsh patch\n[]\n';
    fs.mkdirSync(path.dirname(patchPath), { recursive: true });
    fs.writeFileSync(patchPath, initialPatch, 'utf8');
    fs.writeFileSync(rulesPath, '# Existing DSH rules\n', 'utf8');

    const dry = await runCli(['install', '--host', 'dsh', '--dry-run', '--json'], { homeDir });
    assert.equal(dry.exitCode, 0);
    assert.equal(fs.readFileSync(patchPath, 'utf8'), initialPatch);

    const inst1 = await runCli(['install', '--host', 'deepseek', '--json'], { homeDir });
    assert.equal(inst1.exitCode, 0);
    assert.equal(JSON.parse(inst1.stdout).host, 'deepseek');
    assert.match(fs.readFileSync(patchPath, 'utf8'), /@deepseek-ai\/dsh-mcp-client/);

    const doc = await runCli(['doctor', '--host', 'dsh', '--json'], { homeDir });
    assert.equal(doc.exitCode, 0, doc.stdout);
    const docData = JSON.parse(doc.stdout);
    assert.equal(docData.ok, true);
    assert.ok(docData.checks.some((c) => c.name === 'mcp-stdio' && c.detail.includes('initialize.instructions')));

    const inst2 = await runCli(['install', '--host', 'dsh', '--json'], { homeDir });
    assert.equal(inst2.exitCode, 0);
    assert.equal((fs.readFileSync(patchPath, 'utf8').match(/id: mcp-turnless/g) ?? []).length, 1);

    const uninst = await runCli(['uninstall', '--host', 'deepseek', '--json'], { homeDir });
    assert.equal(uninst.exitCode, 0);
    assert.equal(fs.readFileSync(patchPath, 'utf8'), initialPatch);
    assert.equal(fs.readFileSync(rulesPath, 'utf8'), '# Existing DSH rules\n');

    // Project scope
    const projInst = await runCli(
      ['install', '--host', 'dsh', '--scope', 'project', '--cwd', projectDir, '--json'],
      { homeDir, cwd: projectDir },
    );
    assert.equal(projInst.exitCode, 0);
    assert.equal(fs.existsSync(path.join(projectDir, '.dsh', 'cordis.patch.yml')), true);
    const projDoc = await runCli(
      ['doctor', '--host', 'deepseek', '--scope', 'project', '--cwd', projectDir, '--json'],
      { homeDir, cwd: projectDir },
    );
    assert.equal(projDoc.exitCode, 0, projDoc.stdout);
    const projUninst = await runCli(
      ['uninstall', '--host', 'dsh', '--scope', 'project', '--cwd', projectDir, '--json'],
      { homeDir, cwd: projectDir },
    );
    assert.equal(projUninst.exitCode, 0);
    assert.equal(fs.existsSync(path.join(projectDir, '.dsh', 'cordis.patch.yml')), false);
    assert.equal(fs.existsSync(path.join(projectDir, '.dsh', 'cordis.patch.yml.bak-turnless')), false);
    assert.equal(fs.existsSync(path.join(projectDir, 'AGENTS.md')), false);
    assert.equal(fs.existsSync(path.join(projectDir, 'AGENTS.md.bak-turnless')), false);
  });

  it('respects CODEX_HOME / DSH_HOME env overrides and removes empty mcpServers cleanly', async () => {
    const homeDir = path.join(tempRoot, 'home-env-overrides');
    const customCodexHome = path.join(tempRoot, 'custom-codex-home');
    const customDshHome = path.join(tempRoot, 'custom-dsh-home');

    const codexInst = await runCli(['install', '--host', 'codex', '--json'], {
      homeDir,
      extraEnv: { CODEX_HOME: customCodexHome },
    });
    assert.equal(codexInst.exitCode, 0);
    assert.equal(fs.existsSync(path.join(customCodexHome, 'config.toml')), true);
    assert.equal(fs.existsSync(path.join(homeDir, '.codex', 'config.toml')), false);

    const dshInst = await runCli(['install', '--host', 'dsh', '--json'], {
      homeDir,
      extraEnv: { DSH_HOME: customDshHome },
    });
    assert.equal(dshInst.exitCode, 0);
    assert.equal(fs.existsSync(path.join(customDshHome, 'cordis.patch.yml')), true);
    assert.equal(fs.existsSync(path.join(homeDir, '.dsh', 'cordis.patch.yml')), false);

    const claudeInst = await runCli(['install', '--host', 'claude', '--json'], { homeDir });
    assert.equal(claudeInst.exitCode, 0);
    const claudeUninst = await runCli(['uninstall', '--host', 'claude', '--json'], { homeDir });
    assert.equal(claudeUninst.exitCode, 0);
    assert.equal(readJson(path.join(homeDir, '.claude.json')).mcpServers, undefined);

    // Unrelated user hook whose path contains "turnless" must not be stripped on uninstall
    const hookSettingsPath = path.join(homeDir, '.claude', 'settings.json');
    const customHookCmd = 'node /tmp/turnless-custom/my-project-hook.mjs';
    writeJson(hookSettingsPath, {
      hooks: {
        SessionStart: [{ matcher: '*', hooks: [{ type: 'command', command: customHookCmd }] }],
      },
    });
    const hookInst = await runCli(['install', '--host', 'claude', '--json'], { homeDir });
    assert.equal(hookInst.exitCode, 0);
    const hookUninst = await runCli(['uninstall', '--host', 'claude', '--json'], { homeDir });
    assert.equal(hookUninst.exitCode, 0);
    const preservedHooks = readJson(hookSettingsPath).hooks.SessionStart;
    assert.equal(preservedHooks.length, 1);
    assert.equal(preservedHooks[0].hooks[0].command, customHookCmd);
  });
});
