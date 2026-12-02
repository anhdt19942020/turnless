import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFileAtomic } from '../core/fs-utils.js';
import { renderRoutingRules } from '../rules/routing-rules.js';

export interface ClaudeAdapterOptions {
  homeDir?: string;
  cwd?: string;
  scope?: 'user' | 'project';
  distDir?: string;
  dryRun?: boolean;
}

export interface AdapterActionResult {
  host: 'claude';
  scope: 'user' | 'project';
  dryRun: boolean;
  actions: string[];
  paths: Record<string, string>;
}

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface DoctorResult {
  host: 'claude';
  scope: 'user' | 'project';
  ok: boolean;
  checks: DoctorCheck[];
}

const REQUIRED_TOOLS = ['batch_search', 'outline', 'read_ranges', 'apply_edits', 'run_checks'] as const;

function defaultDistDir(): string {
  return import.meta.dirname ?? path.dirname(fileURLToPath(import.meta.url));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function resolvePaths(opts: ClaudeAdapterOptions) {
  const homeDir = path.resolve(opts.homeDir ?? os.homedir());
  const cwd = path.resolve(opts.cwd ?? process.cwd());
  const scope: 'user' | 'project' = opts.scope ?? 'user';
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

function readJsonRecord(filePath: string): { exists: boolean; data: Record<string, unknown> } {
  if (!fs.existsSync(filePath)) {
    return { exists: false, data: {} };
  }
  const raw = fs.readFileSync(filePath, 'utf8');
  if (raw.trim().length === 0) {
    return { exists: true, data: {} };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON in ${filePath}: ${(err as Error).message}`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`Expected JSON object in ${filePath}`);
  }
  return { exists: true, data: parsed };
}

function backupOnce(filePath: string, dryRun: boolean, actions: string[]): void {
  const bakPath = `${filePath}.bak-turnless`;
  if (!fs.existsSync(filePath) || fs.existsSync(bakPath)) return;
  if (dryRun) {
    actions.push(`would backup ${filePath} -> ${bakPath}`);
    return;
  }
  fs.copyFileSync(filePath, bakPath);
  actions.push(`backed up ${filePath} -> ${bakPath}`);
}

function writeJsonMerged(
  filePath: string,
  data: Record<string, unknown>,
  dryRun: boolean,
  actions: string[],
): void {
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  if (dryRun) {
    actions.push(`would write ${filePath}`);
    return;
  }
  backupOnce(filePath, false, actions);
  writeFileAtomic(filePath, serialized);
  actions.push(`updated ${filePath}`);
}

function copyRuntimeFile(
  srcPath: string,
  destPath: string,
  dryRun: boolean,
  actions: string[],
): void {
  if (!fs.existsSync(srcPath)) {
    throw new Error(`Missing build artifact: ${srcPath}`);
  }
  if (dryRun) {
    actions.push(`would copy ${srcPath} -> ${destPath}`);
    return;
  }
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.copyFileSync(srcPath, destPath);
  actions.push(`copied ${srcPath} -> ${destPath}`);
}

function isTurnlessHookEntry(entry: unknown): boolean {
  if (!isPlainObject(entry)) return false;
  return typeof entry.command === 'string' && entry.command.toLowerCase().includes('turnless');
}

function stripTurnlessSessionStartGroups(rawList: unknown): {
  cleaned: Array<Record<string, unknown>>;
  removed: boolean;
} {
  if (!Array.isArray(rawList)) {
    return { cleaned: [], removed: false };
  }

  const cleaned: Array<Record<string, unknown>> = [];
  let removed = false;

  for (const group of rawList) {
    if (!isPlainObject(group)) continue;
    if (!Array.isArray(group.hooks)) {
      if (isTurnlessHookEntry(group)) {
        removed = true;
      } else {
        cleaned.push(group);
      }
      continue;
    }

    const remainingHooks = group.hooks.filter((hook) => !isTurnlessHookEntry(hook));
    if (remainingHooks.length !== group.hooks.length) {
      removed = true;
    }
    if (remainingHooks.length > 0) {
      cleaned.push({ ...group, hooks: remainingHooks });
    }
  }

  return { cleaned, removed };
}

function hasTurnlessSessionStartHook(rawList: unknown): boolean {
  if (!Array.isArray(rawList)) return false;
  return rawList.some((group) => {
    if (!isPlainObject(group)) return false;
    if (Array.isArray(group.hooks)) {
      return group.hooks.some((hook) => isTurnlessHookEntry(hook));
    }
    return isTurnlessHookEntry(group);
  });
}

async function probeMcpStdio(serverPath: string, cwd: string): Promise<DoctorCheck> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [serverPath], {
      cwd: fs.existsSync(cwd) ? cwd : path.dirname(serverPath),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    let initOk = false;
    let toolsFound: string[] = [];

    const finish = (ok: boolean, detail: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {
        // already exited
      }
      resolve({ name: 'mcp-stdio', ok, detail });
    };

    const timer = setTimeout(() => {
      finish(false, 'Timed out waiting for MCP initialize/tools/list response');
    }, 5000);

    const checkMessages = (): void => {
      const lines = stdout.split(/\r?\n/).filter((l) => l.trim().length > 0);
      for (const line of lines) {
        try {
          const msg = JSON.parse(line) as {
            id?: number;
            result?: {
              serverInfo?: { name?: string };
              tools?: Array<{ name?: string }>;
            };
          };
          if (msg.id === 1 && msg.result?.serverInfo?.name === 'turnless') {
            initOk = true;
          }
          if (msg.id === 2 && Array.isArray(msg.result?.tools)) {
            toolsFound = msg.result.tools
              .map((t) => t.name)
              .filter((n): n is string => typeof n === 'string');
          }
        } catch {
          // ignore non-json line while buffering
        }
      }

      if (initOk && toolsFound.length > 0) {
        const missing = REQUIRED_TOOLS.filter((t) => !toolsFound.includes(t));
        if (missing.length === 0) {
          finish(true, `Verified MCP initialize and all ${REQUIRED_TOOLS.length} tools`);
        } else {
          finish(false, `Missing MCP tools: ${missing.join(', ')}`);
        }
      }
    };

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      checkMessages();
    });

    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      finish(false, `Failed to spawn MCP server: ${err.message}`);
    });

    child.on('close', (code) => {
      checkMessages();
      if (!settled) {
        finish(
          false,
          `MCP server exited (code ${String(code)}) before completing handshake${stderr ? `: ${stderr.trim()}` : ''}`,
        );
      }
    });

    const payload = [
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'turnless-doctor', version: '0.1.0' },
        },
      }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    ].join('\n');

    child.stdin.write(`${payload}\n`);
    child.stdin.end();
  });
}

async function probeClaudeHook(hookPath: string, cwd: string): Promise<DoctorCheck> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [hookPath], {
      cwd: fs.existsSync(cwd) ? cwd : path.dirname(hookPath),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const finish = (ok: boolean, detail: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ name: 'session-start-hook', ok, detail });
    };

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      finish(false, 'Timed out executing Claude SessionStart hook');
    }, 5000);

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });

    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      finish(false, `Failed to spawn hook: ${err.message}`);
    });

    child.on('close', (code) => {
      if (code !== 0) {
        finish(false, `Hook exited with code ${String(code)}${stderr ? `: ${stderr.trim()}` : ''}`);
        return;
      }
      try {
        const parsed = JSON.parse(stdout.trim()) as {
          hookSpecificOutput?: { hookEventName?: string; additionalContext?: unknown };
        };
        const ctx = parsed?.hookSpecificOutput?.additionalContext;
        if (typeof ctx === 'string' && ctx.trim().length > 0) {
          finish(true, `Hook emitted ${ctx.length} chars of SessionStart context`);
          return;
        }
        finish(false, 'Hook JSON missing non-empty hookSpecificOutput.additionalContext');
      } catch (err) {
        finish(false, `Invalid hook JSON output: ${(err as Error).message}`);
      }
    });

    child.stdin.write(`${JSON.stringify({ cwd })}\n`);
    child.stdin.end();
  });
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
    version: '0.1.0',
    description: 'Fewer turns, fewer tokens for Claude Code',
    license: 'MIT',
  };
  const pluginMcp = {
    mcpServers: {
      turnless: {
        type: 'stdio',
        command: 'node',
        args: [paths.installedServerPath],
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

  // Merge MCP config
  const { data: mcpData } = readJsonRecord(paths.mcpConfigPath);
  const existingServers = isPlainObject(mcpData.mcpServers) ? { ...mcpData.mcpServers } : {};
  existingServers.turnless = {
    type: 'stdio',
    command: 'node',
    args: [paths.installedServerPath],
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
  const { cleaned: remainingGroups } = stripTurnlessSessionStartGroups(existingHooks.SessionStart);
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

  // Remove MCP server entry
  if (fs.existsSync(paths.mcpConfigPath)) {
    const { data: mcpData } = readJsonRecord(paths.mcpConfigPath);
    if (isPlainObject(mcpData.mcpServers) && 'turnless' in mcpData.mcpServers) {
      const nextServers = { ...mcpData.mcpServers };
      delete nextServers.turnless;
      writeJsonMerged(
        paths.mcpConfigPath,
        { ...mcpData, mcpServers: nextServers },
        dryRun,
        actions,
      );
    }
  }

  // Remove SessionStart hook entry
  if (fs.existsSync(paths.settingsPath)) {
    const { data: settingsData } = readJsonRecord(paths.settingsPath);
    if (isPlainObject(settingsData.hooks) && 'SessionStart' in settingsData.hooks) {
      const { cleaned, removed } = stripTurnlessSessionStartGroups(settingsData.hooks.SessionStart);
      if (removed) {
        const nextHooks = { ...settingsData.hooks };
        if (cleaned.length > 0) {
          nextHooks.SessionStart = cleaned;
        } else {
          delete nextHooks.SessionStart;
        }
        const nextSettings: Record<string, unknown> = { ...settingsData };
        if (Object.keys(nextHooks).length > 0) {
          nextSettings.hooks = nextHooks;
        } else {
          delete nextSettings.hooks;
        }
        writeJsonMerged(paths.settingsPath, nextSettings, dryRun, actions);
      }
    }
  }

  // Remove rules file
  if (fs.existsSync(paths.rulesPath)) {
    if (dryRun) {
      actions.push(`would remove ${paths.rulesPath}`);
    } else {
      fs.rmSync(paths.rulesPath, { force: true });
      actions.push(`removed ${paths.rulesPath}`);
    }
  }

  // Remove shared user-home runtime dir only when uninstalling user scope
  if (paths.scope === 'user' && fs.existsSync(paths.runtimeDir)) {
    if (dryRun) {
      actions.push(`would remove ${paths.runtimeDir}`);
    } else {
      fs.rmSync(paths.runtimeDir, { recursive: true, force: true });
      actions.push(`removed ${paths.runtimeDir}`);
    }
  }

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

  // Check MCP config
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
    checks.push({
      name: 'mcp-config',
      ok: false,
      detail: (err as Error).message,
    });
  }

  // Check SessionStart hook config
  try {
    const { exists, data } = readJsonRecord(paths.settingsPath);
    const hasHook = exists && isPlainObject(data.hooks) && hasTurnlessSessionStartHook(data.hooks.SessionStart);
    checks.push({
      name: 'hook-config',
      ok: hasHook,
      detail: hasHook
        ? `Found turnless SessionStart hook in ${paths.settingsPath}`
        : `Missing turnless SessionStart hook in ${paths.settingsPath}`,
    });
  } catch (err) {
    checks.push({
      name: 'hook-config',
      ok: false,
      detail: (err as Error).message,
    });
  }

  // Check rules file
  const rulesExists = fs.existsSync(paths.rulesPath) && fs.readFileSync(paths.rulesPath, 'utf8').trim().length > 0;
  checks.push({
    name: 'rules-file',
    ok: rulesExists,
    detail: rulesExists ? `Rules file exists at ${paths.rulesPath}` : `Missing rules file at ${paths.rulesPath}`,
  });

  // Probe MCP server
  if (fs.existsSync(paths.installedServerPath)) {
    checks.push(await probeMcpStdio(paths.installedServerPath, paths.cwd));
  } else {
    checks.push({
      name: 'mcp-stdio',
      ok: false,
      detail: `Server binary missing: ${paths.installedServerPath}`,
    });
  }

  // Probe SessionStart hook
  if (fs.existsSync(paths.installedHookPath)) {
    checks.push(await probeClaudeHook(paths.installedHookPath, paths.cwd));
  } else {
    checks.push({
      name: 'session-start-hook',
      ok: false,
      detail: `Hook script missing: ${paths.installedHookPath}`,
    });
  }

  return {
    host: 'claude',
    scope: paths.scope,
    ok: checks.every((c) => c.ok),
    checks,
  };
}
