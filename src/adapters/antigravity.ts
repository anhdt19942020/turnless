import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeFileAtomic } from '../core/fs-utils.js';
import { renderRoutingRules } from '../rules/routing-rules.js';
import {
  VERSION,
  copyRuntimeFile,
  defaultDistDir,
  isPlainObject,
  isTurnlessHookEntry,
  probeCommandHook,
  probeMcpStdio,
  readJsonRecord,
  removeDirIfUserScope,
  type AdapterActionResult,
  type AdapterOptions,
  type DoctorCheck,
  type DoctorResult,
} from './shared.js';

function resolvePaths(opts: AdapterOptions) {
  const homeDir = path.resolve(opts.homeDir ?? os.homedir());
  const cwd = path.resolve(opts.cwd ?? process.cwd());
  const scope = opts.scope ?? 'user';
  const distDir = path.resolve(opts.distDir ?? defaultDistDir());

  const runtimeDir = path.join(homeDir, '.turnless', 'hosts', 'antigravity');
  const installedServerPath = path.join(runtimeDir, 'server.mjs');
  const installedHookPath = path.join(runtimeDir, 'antigravity-session-start.mjs');

  const pluginDir = scope === 'project'
    ? path.join(cwd, '.agents', 'plugins', 'turnless')
    : path.join(homeDir, '.gemini', 'config', 'plugins', 'turnless');

  const pluginManifestPath = path.join(pluginDir, 'plugin.json');
  const mcpConfigPath = path.join(pluginDir, 'mcp_config.json');
  const hooksConfigPath = path.join(pluginDir, 'hooks.json');
  const rulesPath = path.join(pluginDir, 'rules', 'AGENTS.md');

  return {
    homeDir,
    cwd,
    scope,
    distDir,
    runtimeDir,
    installedServerPath,
    installedHookPath,
    pluginDir,
    pluginManifestPath,
    mcpConfigPath,
    hooksConfigPath,
    rulesPath,
  };
}

/**
 * Install turnless as a native Antigravity plugin (plugin.json, mcp_config.json, hooks.json, rules/AGENTS.md).
 */
export async function install(opts: AdapterOptions = {}): Promise<AdapterActionResult> {
  const dryRun = Boolean(opts.dryRun);
  const paths = resolvePaths(opts);
  const actions: string[] = [];

  copyRuntimeFile(
    path.join(paths.distDir, 'server.mjs'),
    paths.installedServerPath,
    dryRun,
    actions,
  );
  copyRuntimeFile(
    path.join(paths.distDir, 'antigravity-session-start.mjs'),
    paths.installedHookPath,
    dryRun,
    actions,
  );

  const manifest = {
    name: 'turnless',
    version: VERSION,
    description: 'Fewer turns, fewer tokens for Antigravity',
    license: 'MIT',
  };
  const mcpArgs = paths.scope === 'project'
    ? [paths.installedServerPath, '--cwd', paths.cwd]
    : [paths.installedServerPath, '--multi-workspace'];
  const mcpConfig = {
    mcpServers: {
      turnless: {
        command: 'node',
        args: mcpArgs,
        tools: {
          batch_search: { eager: true },
          batch_outline: { eager: true },
          batch_read: { eager: true },
          batch_edit: { eager: true },
          batch_check: { eager: true },
        },
      },
    },
  };
  // Antigravity SessionStart takes a flat array of command handlers directly under the named hook.
  const hooksConfig = {
    'turnless-snapshot': {
      SessionStart: [
        {
          type: 'command',
          command: `node "${paths.installedHookPath}"`,
        },
      ],
    },
  };
  const rulesContent = renderRoutingRules('antigravity');

  if (dryRun) {
    actions.push(`would write ${paths.pluginManifestPath}`);
    actions.push(`would write ${paths.mcpConfigPath}`);
    actions.push(`would write ${paths.hooksConfigPath}`);
    actions.push(`would write ${paths.rulesPath}`);
  } else {
    writeFileAtomic(paths.pluginManifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    writeFileAtomic(paths.mcpConfigPath, `${JSON.stringify(mcpConfig, null, 2)}\n`);
    writeFileAtomic(paths.hooksConfigPath, `${JSON.stringify(hooksConfig, null, 2)}\n`);
    writeFileAtomic(paths.rulesPath, rulesContent);
    actions.push(`installed Antigravity plugin at ${paths.pluginDir}`);
  }

  return {
    host: 'antigravity',
    scope: paths.scope,
    dryRun,
    actions,
    paths: {
      runtimeDir: paths.runtimeDir,
      server: paths.installedServerPath,
      hook: paths.installedHookPath,
      pluginDir: paths.pluginDir,
      pluginManifest: paths.pluginManifestPath,
      mcpConfig: paths.mcpConfigPath,
      hooksConfig: paths.hooksConfigPath,
      rules: paths.rulesPath,
    },
  };
}

/**
 * Remove the turnless Antigravity plugin directory and user-scope runtime artifacts.
 */
export async function uninstall(opts: AdapterOptions = {}): Promise<AdapterActionResult> {
  const dryRun = Boolean(opts.dryRun);
  const paths = resolvePaths(opts);
  const actions: string[] = [];

  if (fs.existsSync(paths.pluginDir)) {
    if (dryRun) {
      actions.push(`would remove ${paths.pluginDir}`);
    } else {
      fs.rmSync(paths.pluginDir, { recursive: true, force: true });
      actions.push(`removed ${paths.pluginDir}`);
    }
  }

  removeDirIfUserScope(paths.scope, paths.runtimeDir, dryRun, actions);

  return {
    host: 'antigravity',
    scope: paths.scope,
    dryRun,
    actions,
    paths: {
      runtimeDir: paths.runtimeDir,
      pluginDir: paths.pluginDir,
      mcpConfig: paths.mcpConfigPath,
      hooksConfig: paths.hooksConfigPath,
      rules: paths.rulesPath,
    },
  };
}

/**
 * Verify Antigravity plugin installation health, MCP tools, and SessionStart hook execution.
 */
export async function doctor(opts: AdapterOptions = {}): Promise<DoctorResult> {
  const paths = resolvePaths(opts);
  const checks: DoctorCheck[] = [];

  const requiredFiles = [
    paths.installedServerPath,
    paths.installedHookPath,
    paths.pluginManifestPath,
  ];
  const missingFiles = requiredFiles.filter((f) => !fs.existsSync(f));
  checks.push({
    name: 'runtime-files',
    ok: missingFiles.length === 0,
    detail: missingFiles.length === 0
      ? `All ${requiredFiles.length} runtime/plugin manifest files exist`
      : `Missing files: ${missingFiles.join(', ')}`,
  });

  const requiredTools = ['batch_search', 'batch_outline', 'batch_read', 'batch_edit', 'batch_check'];
  const expectedScopeArg = paths.scope === 'project' ? '--cwd' : '--multi-workspace';

  try {
    const { exists, data } = readJsonRecord(paths.mcpConfigPath);
    const serverEntry = exists && isPlainObject(data.mcpServers) && isPlainObject(data.mcpServers.turnless)
      ? data.mcpServers.turnless
      : undefined;
    const argsList = Array.isArray(serverEntry?.args) ? serverEntry.args : [];
    const hasScopeArg = argsList.includes(expectedScopeArg);
    const toolsMap = isPlainObject(serverEntry?.tools) ? serverEntry.tools : {};
    const eagerOk = requiredTools.every(
      (name) => isPlainObject(toolsMap[name]) && toolsMap[name].eager === true,
    );
    const hasTurnless = Boolean(serverEntry) && hasScopeArg && eagerOk;
    checks.push({
      name: 'mcp-config',
      ok: hasTurnless,
      detail: hasTurnless
        ? `Found eager mcpServers.turnless (${expectedScopeArg}) in ${paths.mcpConfigPath}`
        : `Missing eager tools or ${expectedScopeArg} in mcpServers.turnless (${paths.mcpConfigPath})`,
    });
  } catch (err) {
    checks.push({ name: 'mcp-config', ok: false, detail: (err as Error).message });
  }

  try {
    const { exists, data } = readJsonRecord(paths.hooksConfigPath);
    const hookEntry = exists ? data['turnless-snapshot'] : undefined;
    const hasHook = isPlainObject(hookEntry)
      && Array.isArray(hookEntry.SessionStart)
      && hookEntry.SessionStart.some((h) => isTurnlessHookEntry(h));
    checks.push({
      name: 'hook-config',
      ok: hasHook,
      detail: hasHook
        ? `Found turnless-snapshot SessionStart hook in ${paths.hooksConfigPath}`
        : `Missing turnless-snapshot SessionStart hook in ${paths.hooksConfigPath}`,
    });
  } catch (err) {
    checks.push({ name: 'hook-config', ok: false, detail: (err as Error).message });
  }

  const rulesExists = fs.existsSync(paths.rulesPath) && fs.readFileSync(paths.rulesPath, 'utf8').trim().length > 0;
  checks.push({
    name: 'rules-file',
    ok: rulesExists,
    detail: rulesExists ? `Rules file exists at ${paths.rulesPath}` : `Missing rules file at ${paths.rulesPath}`,
  });

  if (fs.existsSync(paths.installedServerPath)) {
    const extraArgs = paths.scope === 'user' ? ['--multi-workspace'] : ['--cwd', paths.cwd];
    checks.push(await probeMcpStdio(paths.installedServerPath, paths.cwd, { extraArgs }));
  } else {
    checks.push({ name: 'mcp-stdio', ok: false, detail: `Server binary missing: ${paths.installedServerPath}` });
  }

  if (fs.existsSync(paths.installedHookPath)) {
    checks.push(
      await probeCommandHook({
        hookPath: paths.installedHookPath,
        cwd: paths.cwd,
        stdinPayload: `${JSON.stringify({ cwd: paths.cwd, workspacePaths: [paths.cwd] })}\n`,
        validateStdout: (stdout) => {
          try {
            const parsed = JSON.parse(stdout.trim()) as {
              injectSteps?: Array<{ systemMessage?: { systemMessage?: unknown } }>;
            };
            const msg = parsed?.injectSteps?.[0]?.systemMessage?.systemMessage;
            if (typeof msg === 'string' && msg.trim().length > 0) {
              return { ok: true, detail: `Hook emitted ${msg.length} chars of SessionStart injectSteps context` };
            }
            return { ok: false, detail: 'Hook JSON missing non-empty injectSteps[0].systemMessage.systemMessage' };
          } catch (err) {
            return { ok: false, detail: `Invalid hook JSON output: ${(err as Error).message}` };
          }
        },
      }),
    );
  } else {
    checks.push({ name: 'session-start-hook', ok: false, detail: `Hook script missing: ${paths.installedHookPath}` });
  }

  return {
    host: 'antigravity',
    scope: paths.scope,
    ok: checks.every((c) => c.ok),
    checks,
  };
}
