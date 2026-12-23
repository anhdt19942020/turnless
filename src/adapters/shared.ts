import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFileAtomic } from '../core/fs-utils.js';

export const VERSION = '0.3.0';

export type CanonicalHost =
  | 'claude'
  | 'cursor'
  | 'omp'
  | 'antigravity'
  | 'codex'
  | 'deepseek'
  | 'gemini'
  | 'opencode';

export const HOST_ALIASES: Record<string, CanonicalHost> = {
  agy: 'antigravity',
  dsh: 'deepseek',
};

export type Scope = 'user' | 'project';

export interface AdapterOptions {
  homeDir?: string;
  cwd?: string;
  scope?: Scope;
  distDir?: string;
  dryRun?: boolean;
  dshHome?: string;
}

export interface AdapterActionResult {
  host: CanonicalHost;
  scope: Scope;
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
  host: CanonicalHost;
  scope: Scope;
  ok: boolean;
  checks: DoctorCheck[];
}

export interface HostAdapter {
  install(opts?: AdapterOptions): Promise<AdapterActionResult>;
  uninstall(opts?: AdapterOptions): Promise<AdapterActionResult>;
  doctor(opts?: AdapterOptions): Promise<DoctorResult>;
}

export const REQUIRED_TOOLS = [
  'batch_search',
  'batch_outline',
  'batch_read',
  'batch_edit',
  'batch_check',
] as const;

export function defaultDistDir(): string {
  return import.meta.dirname ?? path.dirname(fileURLToPath(import.meta.url));
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function readJsonRecord(filePath: string): { exists: boolean; data: Record<string, unknown> } {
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

export function backupOnce(filePath: string, dryRun: boolean, actions: string[]): void {
  const bakPath = `${filePath}.bak-turnless`;
  if (!fs.existsSync(filePath) || fs.existsSync(bakPath)) return;
  if (dryRun) {
    actions.push(`would backup ${filePath} -> ${bakPath}`);
    return;
  }
  fs.copyFileSync(filePath, bakPath);
  actions.push(`backed up ${filePath} -> ${bakPath}`);
}

export function writeJsonMerged(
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

export function copyRuntimeFile(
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

const TURNLESS_HOOK_COMMAND_RE = /(?:^|[\\/"'\s])(?:(?:claude|cursor|antigravity|codex|gemini)-session-start|snapshot-hook)\.mjs(?:["'\s]|$)/i;

export function isTurnlessHookEntry(entry: unknown): boolean {
  if (!isPlainObject(entry)) return false;
  if (entry.name === 'turnless-snapshot') return true;
  return typeof entry.command === 'string' && TURNLESS_HOOK_COMMAND_RE.test(entry.command);
}

export function stripTurnlessHookGroups(rawList: unknown): {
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

export function hasTurnlessHookGroup(rawList: unknown): boolean {
  if (!Array.isArray(rawList)) return false;
  return rawList.some((group) => {
    if (!isPlainObject(group)) return false;
    if (Array.isArray(group.hooks)) {
      return group.hooks.some((hook) => isTurnlessHookEntry(hook));
    }
    return isTurnlessHookEntry(group);
  });
}

export function removeFileIfExists(filePath: string, dryRun: boolean, actions: string[]): void {
  if (!fs.existsSync(filePath)) return;
  if (dryRun) {
    actions.push(`would remove ${filePath}`);
    return;
  }
  fs.rmSync(filePath, { force: true });
  actions.push(`removed ${filePath}`);
}

export function removeDirIfUserScope(
  scope: Scope,
  dirPath: string,
  dryRun: boolean,
  actions: string[],
): void {
  if (scope !== 'user' || !fs.existsSync(dirPath)) return;
  if (dryRun) {
    actions.push(`would remove ${dirPath}`);
    return;
  }
  fs.rmSync(dirPath, { recursive: true, force: true });
  actions.push(`removed ${dirPath}`);
}

export function stripTurnlessMcpServerKey(data: Record<string, unknown>): boolean {
  if (!isPlainObject(data.mcpServers) || !('turnless' in data.mcpServers)) {
    return false;
  }
  const nextServers = { ...data.mcpServers };
  delete nextServers.turnless;
  if (Object.keys(nextServers).length > 0) {
    data.mcpServers = nextServers;
  } else {
    delete data.mcpServers;
  }
  return true;
}

export function stripTurnlessSessionStartFromRecord(data: Record<string, unknown>): boolean {
  if (!isPlainObject(data.hooks) || !('SessionStart' in data.hooks)) {
    return false;
  }
  const { cleaned, removed } = stripTurnlessHookGroups(data.hooks.SessionStart);
  if (!removed) return false;
  const nextHooks = { ...data.hooks };
  if (cleaned.length > 0) {
    nextHooks.SessionStart = cleaned;
  } else {
    delete nextHooks.SessionStart;
  }
  if (Object.keys(nextHooks).length > 0) {
    data.hooks = nextHooks;
  } else {
    delete data.hooks;
  }
  return true;
}

export function removeTurnlessMcpFromJson(
  mcpConfigPath: string,
  dryRun: boolean,
  actions: string[],
): void {
  if (!fs.existsSync(mcpConfigPath)) return;
  const { data } = readJsonRecord(mcpConfigPath);
  const nextData = { ...data };
  if (stripTurnlessMcpServerKey(nextData)) {
    writeJsonMerged(mcpConfigPath, nextData, dryRun, actions);
  }
}

export function removeTurnlessSessionStartFromJson(
  settingsPath: string,
  dryRun: boolean,
  actions: string[],
): void {
  if (!fs.existsSync(settingsPath)) return;
  const { data } = readJsonRecord(settingsPath);
  const nextData = { ...data };
  if (stripTurnlessSessionStartFromRecord(nextData)) {
    writeJsonMerged(settingsPath, nextData, dryRun, actions);
  }
}

export interface ProbeMcpOptions {
  extraArgs?: string[];
  expectInstructions?: boolean;
  expectInstructionsPrefix?: string;
  forbidInstructionsSubstring?: string;
  expectAlwaysLoadTools?: readonly string[];
}

export async function probeMcpStdio(
  serverPath: string,
  cwd: string,
  opts: ProbeMcpOptions = {},
): Promise<DoctorCheck> {
  return new Promise((resolve) => {
    const args = [serverPath, ...(opts.extraArgs ?? [])];
    const child = spawn(process.execPath, args, {
      cwd: fs.existsSync(cwd) ? cwd : path.dirname(serverPath),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    let initOk = false;
    let initInstructions: string | undefined;
    let instructionsOk = !opts.expectInstructions;
    let gotToolsList = false;
    let rawTools: Array<{ name?: string; _meta?: Record<string, unknown> }> = [];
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
              instructions?: unknown;
              tools?: Array<{ name?: string; _meta?: Record<string, unknown> }>;
            };
          };
          if (msg.id === 1 && msg.result?.serverInfo?.name === 'turnless') {
            initOk = true;
            initInstructions = typeof msg.result.instructions === 'string' ? msg.result.instructions : undefined;
            if (opts.expectInstructions) {
              instructionsOk = Boolean(initInstructions && initInstructions.trim().length > 0);
            }
          }
          if (msg.id === 2 && Array.isArray(msg.result?.tools)) {
            gotToolsList = true;
            rawTools = msg.result.tools;
            toolsFound = rawTools
              .map((t) => t.name)
              .filter((n): n is string => typeof n === 'string');
          }
        } catch {
          // ignore partial buffer
        }
      }

      if (!initOk || !gotToolsList) return;

      if (!instructionsOk) {
        finish(false, 'MCP initialize missing non-empty instructions snapshot');
        return;
      }
      if (
        opts.expectInstructionsPrefix
        && (!initInstructions || !initInstructions.startsWith(opts.expectInstructionsPrefix))
      ) {
        finish(false, 'MCP initialize.instructions missing expected routing prefix');
        return;
      }
      if (
        opts.forbidInstructionsSubstring
        && initInstructions?.includes(opts.forbidInstructionsSubstring)
      ) {
        finish(false, 'MCP initialize.instructions unexpectedly included forbidden content');
        return;
      }

      const missing = REQUIRED_TOOLS.filter((t) => !toolsFound.includes(t));
      const extra = toolsFound.filter((t) => !(REQUIRED_TOOLS as readonly string[]).includes(t));
      if (missing.length > 0 || extra.length > 0) {
        finish(
          false,
          `Unexpected MCP tool list (missing: [${missing.join(', ')}], extra: [${extra.join(', ')}])`,
        );
        return;
      }

      if (opts.expectAlwaysLoadTools) {
        const bytes = Buffer.byteLength(JSON.stringify({ tools: rawTools }), 'utf8');
        if (bytes >= 8000) {
          finish(false, `MCP tools/list exceeded 8000 UTF-8 bytes (${bytes})`);
          return;
        }
        const expectedSet = new Set(opts.expectAlwaysLoadTools);
        const metaValid = rawTools.every((t) => {
          const name = typeof t.name === 'string' ? t.name : '';
          if (expectedSet.has(name)) {
            return isPlainObject(t._meta) && t._meta['anthropic/alwaysLoad'] === true;
          }
          return t._meta === undefined;
        });
        if (!metaValid) {
          const actual = rawTools
            .filter((t) => isPlainObject(t._meta) && t._meta['anthropic/alwaysLoad'] === true)
            .map((t) => String(t.name));
          finish(
            false,
            `MCP tools/list _meta anthropic/alwaysLoad mismatch: expected (${opts.expectAlwaysLoadTools.join(', ')}), got (${actual.join(', ') || 'none'}); reinstall to refresh the server bundle`,
          );
          return;
        }
      }

      const suffixes: string[] = [];
      if (opts.expectInstructions) suffixes.push('initialize.instructions');
      if (opts.expectInstructionsPrefix) suffixes.push('routing instructions');
      if (opts.expectAlwaysLoadTools) suffixes.push(`alwaysLoad(${opts.expectAlwaysLoadTools.join(', ')})`);
      const suffix = suffixes.length > 0 ? ` + ${suffixes.join(' + ')}` : '';
      finish(true, `Verified MCP initialize${suffix} and all ${REQUIRED_TOOLS.length} tools`);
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
          clientInfo: { name: 'turnless-doctor', version: VERSION },
        },
      }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    ].join('\n');

    child.stdin.write(`${payload}\n`);
    child.stdin.end();
  });
}

export interface ProbeHookOptions {
  name?: string;
  hookPath: string;
  cwd: string;
  stdinPayload: string;
  validateStdout: (stdout: string) => { ok: boolean; detail: string };
}

export async function probeCommandHook(opts: ProbeHookOptions): Promise<DoctorCheck> {
  const checkName = opts.name ?? 'session-start-hook';
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [opts.hookPath], {
      cwd: fs.existsSync(opts.cwd) ? opts.cwd : path.dirname(opts.hookPath),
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
      resolve({ name: checkName, ok, detail });
    };

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      finish(false, `Timed out executing ${checkName}`);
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
      const verdict = opts.validateStdout(stdout);
      finish(verdict.ok, verdict.detail);
    });

    child.stdin.write(opts.stdinPayload);
    child.stdin.end();
  });
}
