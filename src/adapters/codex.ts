import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { renderRoutingRules } from '../rules/routing-rules.js';
import { hasManagedBlock, removeManagedBlockFile, upsertManagedBlockFile } from './managed-block.js';
import {
  copyRuntimeFile,
  defaultDistDir,
  hasTurnlessHookGroup,
  isPlainObject,
  probeCommandHook,
  probeMcpStdio,
  readJsonRecord,
  removeDirIfUserScope,
  removeTurnlessSessionStartFromJson,
  stripTurnlessHookGroups,
  writeJsonMerged,
  type AdapterActionResult,
  type AdapterOptions,
  type DoctorCheck,
  type DoctorResult,
} from './shared.js';
import {
  CODEX_SECTION_NAME,
  hasTomlTableSection,
  removeCodexMcpConfig,
  upsertCodexMcpConfig,
} from './toml-section.js';

function resolvePaths(opts: AdapterOptions) {
  const homeDir = path.resolve(opts.homeDir ?? os.homedir());
  const cwd = path.resolve(opts.cwd ?? process.cwd());
  const scope = opts.scope ?? 'user';
  const distDir = path.resolve(opts.distDir ?? defaultDistDir());

  const runtimeDir = path.join(homeDir, '.turnless', 'hosts', 'codex');
  const installedServerPath = path.join(runtimeDir, 'server.mjs');
  const installedHookPath = path.join(runtimeDir, 'codex-session-start.mjs');

  const envCodexHome = !opts.homeDir && process.env.CODEX_HOME?.trim()
    ? path.resolve(process.env.CODEX_HOME.trim())
    : path.join(homeDir, '.codex');

  const codexBase = scope === 'project'
    ? path.join(cwd, '.codex')
    : envCodexHome;

  const mcpConfigPath = path.join(codexBase, 'config.toml');
  const hooksConfigPath = path.join(codexBase, 'hooks.json');
  const rulesPath = scope === 'project'
    ? path.join(cwd, 'AGENTS.md')
    : path.join(codexBase, 'AGENTS.md');

  return {
    homeDir,
    cwd,
    scope,
    distDir,
    runtimeDir,
    installedServerPath,
    installedHookPath,
    mcpConfigPath,
    hooksConfigPath,
    rulesPath,
  };
}

/**
 * Install turnless runtime, [mcp_servers.turnless] in config.toml, SessionStart hook in hooks.json,
 * and managed routing block in AGENTS.md for OpenAI Codex CLI.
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
    path.join(paths.distDir, 'codex-session-start.mjs'),
    paths.installedHookPath,
    dryRun,
    actions,
  );

  upsertCodexMcpConfig(paths.mcpConfigPath, paths.installedServerPath, dryRun, actions);

  const { data: hooksData } = readJsonRecord(paths.hooksConfigPath);
  const existingHooks = isPlainObject(hooksData.hooks) ? { ...hooksData.hooks } : {};
  const { cleaned: remainingGroups } = stripTurnlessHookGroups(existingHooks.SessionStart);
  remainingGroups.push({
    matcher: '^(startup|resume)$',
    hooks: [
      {
        type: 'command',
        command: `node "${paths.installedHookPath}"`,
        timeout: 5,
        statusMessage: 'Loading turnless workspace snapshot',
      },
    ],
  });
  existingHooks.SessionStart = remainingGroups;
  writeJsonMerged(
    paths.hooksConfigPath,
    { ...hooksData, hooks: existingHooks },
    dryRun,
    actions,
  );

  upsertManagedBlockFile(paths.rulesPath, renderRoutingRules('codex'), dryRun, actions);

  actions.push('note: run /hooks in Codex TUI if prompted to trust the SessionStart hook');

  return {
    host: 'codex',
    scope: paths.scope,
    dryRun,
    actions,
    paths: {
      runtimeDir: paths.runtimeDir,
      server: paths.installedServerPath,
      hook: paths.installedHookPath,
      mcpConfig: paths.mcpConfigPath,
      hooksConfig: paths.hooksConfigPath,
      rules: paths.rulesPath,
    },
  };
}

/**
 * Remove only turnless entries from Codex config.toml, hooks.json, and AGENTS.md.
 */
export async function uninstall(opts: AdapterOptions = {}): Promise<AdapterActionResult> {
  const dryRun = Boolean(opts.dryRun);
  const paths = resolvePaths(opts);
  const actions: string[] = [];

  removeCodexMcpConfig(paths.mcpConfigPath, dryRun, actions);
  removeTurnlessSessionStartFromJson(paths.hooksConfigPath, dryRun, actions);

  removeManagedBlockFile(paths.rulesPath, dryRun, actions);
  removeDirIfUserScope(paths.scope, paths.runtimeDir, dryRun, actions);

  return {
    host: 'codex',
    scope: paths.scope,
    dryRun,
    actions,
    paths: {
      runtimeDir: paths.runtimeDir,
      mcpConfig: paths.mcpConfigPath,
      hooksConfig: paths.hooksConfigPath,
      rules: paths.rulesPath,
    },
  };
}

/**
 * Verify Codex installation health, config.toml MCP entry, hooks.json, AGENTS.md, and stdio probes.
 */
export async function doctor(opts: AdapterOptions = {}): Promise<DoctorResult> {
  const paths = resolvePaths(opts);
  const checks: DoctorCheck[] = [];

  const requiredFiles = [paths.installedServerPath, paths.installedHookPath];
  const missingFiles = requiredFiles.filter((f) => !fs.existsSync(f));
  checks.push({
    name: 'runtime-files',
    ok: missingFiles.length === 0,
    detail: missingFiles.length === 0
      ? `All ${requiredFiles.length} runtime files exist`
      : `Missing runtime files: ${missingFiles.join(', ')}`,
  });

  try {
    const rawToml = fs.existsSync(paths.mcpConfigPath) ? fs.readFileSync(paths.mcpConfigPath, 'utf8') : '';
    const hasSection = hasTomlTableSection(rawToml, CODEX_SECTION_NAME);
    checks.push({
      name: 'mcp-config',
      ok: hasSection,
      detail: hasSection
        ? `Found [${CODEX_SECTION_NAME}] in ${paths.mcpConfigPath}`
        : `Missing [${CODEX_SECTION_NAME}] in ${paths.mcpConfigPath}`,
    });
  } catch (err) {
    checks.push({ name: 'mcp-config', ok: false, detail: (err as Error).message });
  }

  try {
    const { exists, data } = readJsonRecord(paths.hooksConfigPath);
    const hasHook = exists && isPlainObject(data.hooks) && hasTurnlessHookGroup(data.hooks.SessionStart);
    checks.push({
      name: 'hook-config',
      ok: hasHook,
      detail: hasHook
        ? `Found turnless SessionStart hook in ${paths.hooksConfigPath} (approve via /hooks in Codex TUI if prompted)`
        : `Missing turnless SessionStart hook in ${paths.hooksConfigPath}`,
    });
  } catch (err) {
    checks.push({ name: 'hook-config', ok: false, detail: (err as Error).message });
  }

  try {
    const rulesOk = fs.existsSync(paths.rulesPath) && hasManagedBlock(fs.readFileSync(paths.rulesPath, 'utf8'));
    checks.push({
      name: 'rules-file',
      ok: rulesOk,
      detail: rulesOk
        ? `Found managed turnless block in ${paths.rulesPath}`
        : `Missing managed turnless block in ${paths.rulesPath}`,
    });
  } catch (err) {
    checks.push({ name: 'rules-file', ok: false, detail: (err as Error).message });
  }

  if (fs.existsSync(paths.installedServerPath)) {
    checks.push(await probeMcpStdio(paths.installedServerPath, paths.cwd));
  } else {
    checks.push({ name: 'mcp-stdio', ok: false, detail: `Server binary missing: ${paths.installedServerPath}` });
  }

  if (fs.existsSync(paths.installedHookPath)) {
    checks.push(
      await probeCommandHook({
        hookPath: paths.installedHookPath,
        cwd: paths.cwd,
        stdinPayload: `${JSON.stringify({ hook_event_name: 'SessionStart', cwd: paths.cwd })}\n`,
        validateStdout: (stdout) => {
          const text = stdout.trim();
          if (text.length > 0 && text.includes('turnless workspace snapshot')) {
            return { ok: true, detail: `Hook emitted ${text.length} chars of SessionStart stdout context` };
          }
          return { ok: false, detail: 'Hook stdout missing turnless workspace snapshot' };
        },
      }),
    );
  } else {
    checks.push({ name: 'session-start-hook', ok: false, detail: `Hook script missing: ${paths.installedHookPath}` });
  }

  return {
    host: 'codex',
    scope: paths.scope,
    ok: checks.every((c) => c.ok),
    checks,
  };
}
