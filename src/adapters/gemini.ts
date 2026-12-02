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
  stripTurnlessHookGroups,
  stripTurnlessMcpServerKey,
  stripTurnlessSessionStartFromRecord,
  writeJsonMerged,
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

  const runtimeDir = path.join(homeDir, '.turnless', 'hosts', 'gemini');
  const installedServerPath = path.join(runtimeDir, 'server.mjs');
  const installedHookPath = path.join(runtimeDir, 'gemini-session-start.mjs');

  const geminiBase = scope === 'project'
    ? path.join(cwd, '.gemini')
    : path.join(homeDir, '.gemini');

  const settingsPath = path.join(geminiBase, 'settings.json');
  const rulesPath = scope === 'project'
    ? path.join(cwd, 'GEMINI.md')
    : path.join(geminiBase, 'GEMINI.md');

  return {
    homeDir,
    cwd,
    scope,
    distDir,
    runtimeDir,
    installedServerPath,
    installedHookPath,
    settingsPath,
    rulesPath,
  };
}

/**
 * Install turnless runtime, settings.json (mcpServers + SessionStart hook), and managed GEMINI.md block.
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
    path.join(paths.distDir, 'gemini-session-start.mjs'),
    paths.installedHookPath,
    dryRun,
    actions,
  );

  // Merge both mcpServers.turnless and hooks.SessionStart in a single atomic settings.json write.
  const { data: settingsData } = readJsonRecord(paths.settingsPath);
  const existingServers = isPlainObject(settingsData.mcpServers) ? { ...settingsData.mcpServers } : {};
  existingServers.turnless = {
    command: 'node',
    args: [paths.installedServerPath],
  };

  const existingHooks = isPlainObject(settingsData.hooks) ? { ...settingsData.hooks } : {};
  const { cleaned: remainingGroups } = stripTurnlessHookGroups(existingHooks.SessionStart);
  remainingGroups.push({
    matcher: 'startup',
    hooks: [
      {
        name: 'turnless-snapshot',
        type: 'command',
        command: `node "${paths.installedHookPath}"`,
        description: 'Inject a compact turnless workspace snapshot at SessionStart',
      },
    ],
  });
  existingHooks.SessionStart = remainingGroups;

  writeJsonMerged(
    paths.settingsPath,
    { ...settingsData, mcpServers: existingServers, hooks: existingHooks },
    dryRun,
    actions,
  );

  upsertManagedBlockFile(paths.rulesPath, renderRoutingRules('gemini'), dryRun, actions);

  return {
    host: 'gemini',
    scope: paths.scope,
    dryRun,
    actions,
    paths: {
      runtimeDir: paths.runtimeDir,
      server: paths.installedServerPath,
      hook: paths.installedHookPath,
      settings: paths.settingsPath,
      rules: paths.rulesPath,
    },
  };
}

/**
 * Remove only turnless entries from Gemini CLI settings.json and GEMINI.md.
 */
export async function uninstall(opts: AdapterOptions = {}): Promise<AdapterActionResult> {
  const dryRun = Boolean(opts.dryRun);
  const paths = resolvePaths(opts);
  const actions: string[] = [];

  if (fs.existsSync(paths.settingsPath)) {
    const { data: settingsData } = readJsonRecord(paths.settingsPath);
    const nextSettings: Record<string, unknown> = { ...settingsData };
    const changedMcp = stripTurnlessMcpServerKey(nextSettings);
    const changedHook = stripTurnlessSessionStartFromRecord(nextSettings);
    if (changedMcp || changedHook) {
      writeJsonMerged(paths.settingsPath, nextSettings, dryRun, actions);
    }
  }

  removeManagedBlockFile(paths.rulesPath, dryRun, actions);
  removeDirIfUserScope(paths.scope, paths.runtimeDir, dryRun, actions);

  return {
    host: 'gemini',
    scope: paths.scope,
    dryRun,
    actions,
    paths: {
      runtimeDir: paths.runtimeDir,
      settings: paths.settingsPath,
      rules: paths.rulesPath,
    },
  };
}

/**
 * Verify Gemini CLI installation health, settings.json, GEMINI.md, MCP stdio, and SessionStart hook.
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
    const { exists, data } = readJsonRecord(paths.settingsPath);
    const hasMcp = exists && isPlainObject(data.mcpServers) && isPlainObject(data.mcpServers.turnless);
    const hasHook = exists && isPlainObject(data.hooks) && hasTurnlessHookGroup(data.hooks.SessionStart);
    checks.push({
      name: 'mcp-config',
      ok: hasMcp,
      detail: hasMcp
        ? `Found mcpServers.turnless in ${paths.settingsPath}`
        : `Missing mcpServers.turnless in ${paths.settingsPath}`,
    });
    checks.push({
      name: 'hook-config',
      ok: hasHook,
      detail: hasHook
        ? `Found turnless SessionStart hook in ${paths.settingsPath}`
        : `Missing turnless SessionStart hook in ${paths.settingsPath}`,
    });
  } catch (err) {
    const msg = (err as Error).message;
    checks.push({ name: 'mcp-config', ok: false, detail: msg });
    checks.push({ name: 'hook-config', ok: false, detail: msg });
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
        stdinPayload: `${JSON.stringify({ cwd: paths.cwd })}\n`,
        validateStdout: (stdout) => {
          try {
            const parsed = JSON.parse(stdout.trim()) as {
              hookSpecificOutput?: { additionalContext?: unknown };
            };
            const ctx = parsed?.hookSpecificOutput?.additionalContext;
            if (typeof ctx === 'string' && ctx.trim().length > 0) {
              return { ok: true, detail: `Hook emitted ${ctx.length} chars of SessionStart context` };
            }
            return { ok: false, detail: 'Hook JSON missing non-empty hookSpecificOutput.additionalContext' };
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
    host: 'gemini',
    scope: paths.scope,
    ok: checks.every((c) => c.ok),
    checks,
  };
}
