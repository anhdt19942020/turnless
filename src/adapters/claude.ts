import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeFileAtomic } from '../core/fs-utils.js';
import { CLAUDE_ALWAYS_LOAD_TOOLS, CLAUDE_ROUTING_INSTRUCTIONS_PREFIX } from '../mcp/create-server.js';
import { renderRoutingRules } from '../rules/routing-rules.js';
import {
  VERSION,
  copyRuntimeFile,
  defaultDistDir,
  hasTurnlessHookGroup,
  isPlainObject,
  probeCommandHook,
  probeMcpStdio,
  readJsonRecord,
  removeDirIfUserScope,
  removeFileIfExists,
  removeTurnlessMcpFromJson,
  removeTurnlessSessionStartFromJson,
  stripTurnlessHookGroups,
  writeJsonMerged,
  type AdapterActionResult,
  type AdapterOptions,
  type DoctorCheck,
  type DoctorResult,
} from './shared.js';

export type ClaudeAdapterOptions = AdapterOptions;
export type { AdapterActionResult, DoctorCheck, DoctorResult };

function resolvePaths(opts: ClaudeAdapterOptions) {
  const homeDir = path.resolve(opts.homeDir ?? os.homedir());
  const cwd = path.resolve(opts.cwd ?? process.cwd());
  const scope = opts.scope ?? 'user';
  const distDir = path.resolve(opts.distDir ?? defaultDistDir());

  const runtimeDir = path.join(homeDir, '.turnless', 'hosts', 'claude');
  const installedServerPath = path.join(runtimeDir, 'server.mjs');
  const installedHookPath = path.join(runtimeDir, 'claude-session-start.mjs');
  const pluginDir = path.join(runtimeDir, 'plugin');

  const mcpConfigPath = scope === 'project'
    ? path.join(cwd, '.mcp.json')
    : path.join(homeDir, '.claude.json');

  const claudeConfigDir = scope === 'project'
    ? path.join(cwd, '.claude')
    : path.join(homeDir, '.claude');

  const settingsPath = path.join(claudeConfigDir, 'settings.json');
  const rulesPath = path.join(claudeConfigDir, 'rules', 'turnless.md');

  return {
    homeDir,
    cwd,
    scope,
    distDir,
    runtimeDir,
    installedServerPath,
    installedHookPath,
    pluginDir,
    mcpConfigPath,
    settingsPath,
    rulesPath,
  };
}

/**
 * Install turnless runtime, MCP config, SessionStart hook, and routing rules for Claude Code.
 */
export async function install(opts: ClaudeAdapterOptions = {}): Promise<AdapterActionResult> {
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
    path.join(paths.distDir, 'claude-session-start.mjs'),
    paths.installedHookPath,
    dryRun,
    actions,
  );

  // Generate self-contained local plugin directory under ~/.turnless/hosts/claude/plugin/
  const pluginMetaPath = path.join(paths.pluginDir, '.claude-plugin', 'plugin.json');
  const pluginMcpPath = path.join(paths.pluginDir, '.mcp.json');
  const pluginHooksPath = path.join(paths.pluginDir, 'hooks', 'hooks.json');

  const pluginMeta = {
    name: 'turnless',
    version: VERSION,
    description: 'Fewer turns, fewer tokens for Claude Code',
    license: 'MIT',
  };
  const pluginMcp = {
    mcpServers: {
      turnless: {
        type: 'stdio',
        command: 'node',
        args: [paths.installedServerPath, '--claude'],
      },
    },
  };
  const pluginHooks = {
    description: 'Inject a compact workspace snapshot at session start',
    hooks: {
      SessionStart: [
        {
          matcher: '*',
          hooks: [
            {
              type: 'command',
              command: `node "${paths.installedHookPath}"`,
            },
          ],
        },
      ],
    },
  };

  if (dryRun) {
    actions.push(`would write ${pluginMetaPath}`);
    actions.push(`would write ${pluginMcpPath}`);
    actions.push(`would write ${pluginHooksPath}`);
  } else {
    writeFileAtomic(pluginMetaPath, `${JSON.stringify(pluginMeta, null, 2)}\n`);
    writeFileAtomic(pluginMcpPath, `${JSON.stringify(pluginMcp, null, 2)}\n`);
    writeFileAtomic(pluginHooksPath, `${JSON.stringify(pluginHooks, null, 2)}\n`);
    actions.push(`generated plugin directory ${paths.pluginDir}`);
  }

  // Merge MCP config (preserve user-level properties such as opt-out keys on mcpServers.turnless)
  const { data: mcpData } = readJsonRecord(paths.mcpConfigPath);
  const existingServers = isPlainObject(mcpData.mcpServers) ? { ...mcpData.mcpServers } : {};
  const priorTurnless = isPlainObject(existingServers.turnless) ? existingServers.turnless : {};
  existingServers.turnless = {
    ...priorTurnless,
    type: 'stdio',
    command: 'node',
    args: [paths.installedServerPath, '--claude'],
  };
  writeJsonMerged(
    paths.mcpConfigPath,
    { ...mcpData, mcpServers: existingServers },
    dryRun,
    actions,
  );

  // Merge SessionStart hook in settings.json
  const { data: settingsData } = readJsonRecord(paths.settingsPath);
  const existingHooks = isPlainObject(settingsData.hooks) ? { ...settingsData.hooks } : {};
  const { cleaned: remainingGroups } = stripTurnlessHookGroups(existingHooks.SessionStart);
  remainingGroups.push({
    matcher: '*',
    hooks: [
      {
        type: 'command',
        command: `node "${paths.installedHookPath}"`,
      },
    ],
  });
  existingHooks.SessionStart = remainingGroups;
  writeJsonMerged(
    paths.settingsPath,
    { ...settingsData, hooks: existingHooks },
    dryRun,
    actions,
  );

  // Write routing rules
  const rulesContent = renderRoutingRules('claude');
  if (dryRun) {
    actions.push(`would write ${paths.rulesPath}`);
  } else {
    writeFileAtomic(paths.rulesPath, rulesContent);
    actions.push(`wrote ${paths.rulesPath}`);
  }

  return {
    host: 'claude',
    scope: paths.scope,
    dryRun,
    actions,
    paths: {
      runtimeDir: paths.runtimeDir,
      server: paths.installedServerPath,
      hook: paths.installedHookPath,
      pluginDir: paths.pluginDir,
      mcpConfig: paths.mcpConfigPath,
      settings: paths.settingsPath,
      rules: paths.rulesPath,
    },
  };
}

/**
 * Remove only turnless configuration and runtime artifacts for Claude Code.
 */
export async function uninstall(opts: ClaudeAdapterOptions = {}): Promise<AdapterActionResult> {
  const dryRun = Boolean(opts.dryRun);
  const paths = resolvePaths(opts);
  const actions: string[] = [];

  removeTurnlessMcpFromJson(paths.mcpConfigPath, dryRun, actions);
  removeTurnlessSessionStartFromJson(paths.settingsPath, dryRun, actions);

  removeFileIfExists(paths.rulesPath, dryRun, actions);
  removeDirIfUserScope(paths.scope, paths.runtimeDir, dryRun, actions);

  return {
    host: 'claude',
    scope: paths.scope,
    dryRun,
    actions,
    paths: {
      runtimeDir: paths.runtimeDir,
      mcpConfig: paths.mcpConfigPath,
      settings: paths.settingsPath,
      rules: paths.rulesPath,
    },
  };
}

/**
 * Verify Claude Code installation health, MCP tools, and SessionStart hook execution.
 */
export async function doctor(opts: ClaudeAdapterOptions = {}): Promise<DoctorResult> {
  const paths = resolvePaths(opts);
  const checks: DoctorCheck[] = [];

  const requiredFiles = [
    paths.installedServerPath,
    paths.installedHookPath,
    path.join(paths.pluginDir, '.claude-plugin', 'plugin.json'),
    path.join(paths.pluginDir, '.mcp.json'),
    path.join(paths.pluginDir, 'hooks', 'hooks.json'),
  ];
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
    const mainEntry = exists && isPlainObject(data.mcpServers) && isPlainObject(data.mcpServers.turnless)
      ? data.mcpServers.turnless
      : null;
    const mainHasFlag = Boolean(mainEntry && Array.isArray(mainEntry.args) && mainEntry.args.includes('--claude'));

    const pluginMcpPath = path.join(paths.pluginDir, '.mcp.json');
    const pluginRecord = readJsonRecord(pluginMcpPath);
    const pluginEntry = pluginRecord.exists
      && isPlainObject(pluginRecord.data.mcpServers)
      && isPlainObject(pluginRecord.data.mcpServers.turnless)
      ? pluginRecord.data.mcpServers.turnless
      : null;
    const pluginHasFlag = Boolean(pluginEntry && Array.isArray(pluginEntry.args) && pluginEntry.args.includes('--claude'));

    const hasTurnless = mainHasFlag && pluginHasFlag;
    checks.push({
      name: 'mcp-config',
      ok: hasTurnless,
      detail: hasTurnless
        ? `Found mcpServers.turnless (--claude) in ${paths.mcpConfigPath} and ${pluginMcpPath}`
        : `Missing mcpServers.turnless or --claude arg in ${paths.mcpConfigPath} / ${pluginMcpPath}`,
    });
  } catch (err) {
    checks.push({ name: 'mcp-config', ok: false, detail: (err as Error).message });
  }

  try {
    const { exists, data } = readJsonRecord(paths.settingsPath);
    const hasHook = exists && isPlainObject(data.hooks) && hasTurnlessHookGroup(data.hooks.SessionStart);
    checks.push({
      name: 'hook-config',
      ok: hasHook,
      detail: hasHook
        ? `Found turnless SessionStart hook in ${paths.settingsPath}`
        : `Missing turnless SessionStart hook in ${paths.settingsPath}`,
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
    checks.push(
      await probeMcpStdio(paths.installedServerPath, paths.cwd, {
        extraArgs: ['--claude'],
        expectInstructionsPrefix: CLAUDE_ROUTING_INSTRUCTIONS_PREFIX,
        forbidInstructionsSubstring: '[turnless workspace snapshot',
        expectAlwaysLoadTools: CLAUDE_ALWAYS_LOAD_TOOLS,
      }),
    );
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
    host: 'claude',
    scope: paths.scope,
    ok: checks.every((c) => c.ok),
    checks,
  };
}
