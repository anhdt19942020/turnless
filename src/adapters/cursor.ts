import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeFileAtomic } from '../core/fs-utils.js';
import { renderRoutingRules } from '../rules/routing-rules.js';
import {
  copyRuntimeFile,
  defaultDistDir,
  isPlainObject,
  isTurnlessHookEntry,
  probeCommandHook,
  probeMcpStdio,
  readJsonRecord,
  removeDirIfUserScope,
  removeFileIfExists,
  removeTurnlessMcpFromJson,
  writeJsonMerged,
  type AdapterActionResult,
  type AdapterOptions,
  type DoctorCheck,
  type DoctorResult,
} from './shared.js';

export type CursorAdapterOptions = AdapterOptions;
export type { AdapterActionResult, DoctorCheck, DoctorResult };

function resolvePaths(opts: CursorAdapterOptions) {
  const homeDir = path.resolve(opts.homeDir ?? os.homedir());
  const cwd = path.resolve(opts.cwd ?? process.cwd());
  const scope = opts.scope ?? 'user';
  const distDir = path.resolve(opts.distDir ?? defaultDistDir());

  const runtimeDir = path.join(homeDir, '.turnless', 'hosts', 'cursor');
  const installedServerPath = path.join(runtimeDir, 'server.mjs');
  const installedHookPath = path.join(runtimeDir, 'cursor-session-start.mjs');

  const cursorDir = scope === 'project'
    ? path.join(cwd, '.cursor')
    : path.join(homeDir, '.cursor');

  const mcpConfigPath = path.join(cursorDir, 'mcp.json');
  const hooksConfigPath = path.join(cursorDir, 'hooks.json');
  const rulesPath = path.join(cursorDir, 'rules', 'turnless.mdc');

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
 * Install turnless runtime, MCP config, sessionStart hook, and routing rules for Cursor.
 */
export async function install(opts: CursorAdapterOptions = {}): Promise<AdapterActionResult> {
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
    path.join(paths.distDir, 'cursor-session-start.mjs'),
    paths.installedHookPath,
    dryRun,
    actions,
  );

  // Merge mcp.json
  const { data: mcpData } = readJsonRecord(paths.mcpConfigPath);
  const existingServers = isPlainObject(mcpData.mcpServers) ? { ...mcpData.mcpServers } : {};
  existingServers.turnless = {
    command: 'node',
    args: [paths.installedServerPath],
  };
  writeJsonMerged(
    paths.mcpConfigPath,
    { ...mcpData, mcpServers: existingServers },
    dryRun,
    actions,
  );

  // Merge hooks.json
  const { data: hooksData } = readJsonRecord(paths.hooksConfigPath);
  const version = typeof hooksData.version === 'number' ? hooksData.version : 1;
  const existingHooks = isPlainObject(hooksData.hooks) ? { ...hooksData.hooks } : {};
  const existingSessionStart = Array.isArray(existingHooks.sessionStart)
    ? existingHooks.sessionStart.filter((entry) => !isTurnlessHookEntry(entry))
    : [];

  existingSessionStart.push({
    command: `node "${paths.installedHookPath}"`,
  });
  existingHooks.sessionStart = existingSessionStart;

  writeJsonMerged(
    paths.hooksConfigPath,
    { ...hooksData, version, hooks: existingHooks },
    dryRun,
    actions,
  );

  // Write rules file (.mdc)
  const rulesContent = renderRoutingRules('cursor');
  if (dryRun) {
    actions.push(`would write ${paths.rulesPath}`);
  } else {
    writeFileAtomic(paths.rulesPath, rulesContent);
    actions.push(`wrote ${paths.rulesPath}`);
  }

  return {
    host: 'cursor',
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
 * Remove only turnless configuration and runtime artifacts for Cursor.
 */
export async function uninstall(opts: CursorAdapterOptions = {}): Promise<AdapterActionResult> {
  const dryRun = Boolean(opts.dryRun);
  const paths = resolvePaths(opts);
  const actions: string[] = [];

  removeTurnlessMcpFromJson(paths.mcpConfigPath, dryRun, actions);

  if (fs.existsSync(paths.hooksConfigPath)) {
    const { data: hooksData } = readJsonRecord(paths.hooksConfigPath);
    if (isPlainObject(hooksData.hooks) && Array.isArray(hooksData.hooks.sessionStart)) {
      const existing = hooksData.hooks.sessionStart;
      const filtered = existing.filter((entry) => !isTurnlessHookEntry(entry));
      if (filtered.length !== existing.length) {
        const nextHooks = { ...hooksData.hooks };
        if (filtered.length > 0) {
          nextHooks.sessionStart = filtered;
        } else {
          delete nextHooks.sessionStart;
        }
        writeJsonMerged(
          paths.hooksConfigPath,
          { ...hooksData, hooks: nextHooks },
          dryRun,
          actions,
        );
      }
    }
  }

  removeFileIfExists(paths.rulesPath, dryRun, actions);
  removeDirIfUserScope(paths.scope, paths.runtimeDir, dryRun, actions);

  return {
    host: 'cursor',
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
 * Verify Cursor installation health, MCP tools, and sessionStart hook execution.
 */
export async function doctor(opts: CursorAdapterOptions = {}): Promise<DoctorResult> {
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
    const { exists, data } = readJsonRecord(paths.mcpConfigPath);
    const hasTurnless = exists && isPlainObject(data.mcpServers) && isPlainObject(data.mcpServers.turnless);
    checks.push({
      name: 'mcp-config',
      ok: hasTurnless,
      detail: hasTurnless
        ? `Found mcpServers.turnless in ${paths.mcpConfigPath}`
        : `Missing mcpServers.turnless in ${paths.mcpConfigPath}`,
    });
  } catch (err) {
    checks.push({ name: 'mcp-config', ok: false, detail: (err as Error).message });
  }

  try {
    const { exists, data } = readJsonRecord(paths.hooksConfigPath);
    const hasHook = exists
      && isPlainObject(data.hooks)
      && Array.isArray(data.hooks.sessionStart)
      && data.hooks.sessionStart.some((entry) => isTurnlessHookEntry(entry));
    checks.push({
      name: 'hook-config',
      ok: hasHook,
      detail: hasHook
        ? `Found turnless sessionStart hook in ${paths.hooksConfigPath}`
        : `Missing turnless sessionStart hook in ${paths.hooksConfigPath}`,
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
    checks.push(await probeMcpStdio(paths.installedServerPath, paths.cwd));
  } else {
    checks.push({ name: 'mcp-stdio', ok: false, detail: `Server binary missing: ${paths.installedServerPath}` });
  }

  if (fs.existsSync(paths.installedHookPath)) {
    checks.push(
      await probeCommandHook({
        hookPath: paths.installedHookPath,
        cwd: paths.cwd,
        stdinPayload: `${JSON.stringify({ workspace_roots: [paths.cwd] })}\n`,
        validateStdout: (stdout) => {
          try {
            const parsed = JSON.parse(stdout.trim()) as { additional_context?: unknown };
            const ctx = parsed?.additional_context;
            if (typeof ctx === 'string' && ctx.trim().length > 0) {
              return { ok: true, detail: `Hook emitted ${ctx.length} chars of sessionStart context` };
            }
            return { ok: false, detail: 'Hook JSON missing non-empty additional_context' };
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
    host: 'cursor',
    scope: paths.scope,
    ok: checks.every((c) => c.ok),
    checks,
  };
}
