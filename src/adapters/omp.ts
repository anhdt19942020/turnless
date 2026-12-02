import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { writeFileAtomic } from '../core/fs-utils.js';
import { renderRoutingRules } from '../rules/routing-rules.js';

export interface OmpAdapterOptions {
  homeDir?: string;
  cwd?: string;
  scope?: 'user' | 'project';
  distDir?: string;
  dryRun?: boolean;
}

export interface AdapterActionResult {
  host: 'omp';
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
  host: 'omp';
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

function resolvePaths(opts: OmpAdapterOptions) {
  const homeDir = path.resolve(opts.homeDir ?? os.homedir());
  const cwd = path.resolve(opts.cwd ?? process.cwd());
  const scope: 'user' | 'project' = opts.scope ?? 'user';
  const distDir = path.resolve(opts.distDir ?? defaultDistDir());

  const runtimeDir = path.join(homeDir, '.turnless', 'hosts', 'omp');
  const installedServerPath = path.join(runtimeDir, 'server.mjs');
  const installedSnapshotLibPath = path.join(runtimeDir, 'snapshot-lib.mjs');

  const ompBase = scope === 'project'
    ? path.join(cwd, '.omp')
    : path.join(homeDir, '.omp', 'agent');

  const mcpConfigPath = path.join(ompBase, 'mcp.json');
  const extensionPath = path.join(ompBase, 'extensions', 'turnless-snapshot.js');
  const rulesPath = path.join(ompBase, 'rules', 'turnless.md');

  return {
    homeDir,
    cwd,
    scope,
    distDir,
    runtimeDir,
    installedServerPath,
    installedSnapshotLibPath,
    mcpConfigPath,
    extensionPath,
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

function renderOmpExtension(snapshotLibPath: string): string {
  const importUrl = pathToFileURL(snapshotLibPath).href;
  return `import { buildWorkspaceSnapshot } from ${JSON.stringify(importUrl)};

export default function turnlessSnapshot(pi) {
  let sent = false;

  pi.on('before_agent_start', async (event, ctx) => {
    if (sent) return;
    if (event?.is_subagent || ctx?.isSubagent || ctx?.agent?.kind === 'sub') {
      return;
    }
    sent = true;
    try {
      const workspaceCwd = typeof ctx?.cwd === 'string' && ctx.cwd.length > 0
        ? ctx.cwd
        : process.cwd();
      const content = buildWorkspaceSnapshot(workspaceCwd);
      if (!content) return;
      return {
        message: {
          customType: 'turnless-snapshot',
          content,
          display: false,
        },
      };
    } catch {
      return;
    }
  });

  pi.on('session_shutdown', () => {
    sent = false;
  });
}
`;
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
          // ignore partial buffer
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

async function probeOmpExtension(extensionPath: string, cwd: string): Promise<DoctorCheck> {
  try {
    const extUrl = `${pathToFileURL(extensionPath).href}?t=${Date.now()}`;
    const mod = await import(extUrl) as { default?: unknown };
    if (typeof mod.default !== 'function') {
      return {
        name: 'omp-extension',
        ok: false,
        detail: `Extension ${extensionPath} does not export a default function`,
      };
    }

    const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => Promise<unknown> | unknown>>();
    const mockPi = {
      on(eventName: string, handler: (event: unknown, ctx: unknown) => Promise<unknown> | unknown) {
        const list = handlers.get(eventName) ?? [];
        list.push(handler);
        handlers.set(eventName, list);
      },
    };

    (mod.default as (pi: typeof mockPi) => void)(mockPi);

    const startHandlers = handlers.get('before_agent_start') ?? [];
    if (startHandlers.length === 0) {
      return {
        name: 'omp-extension',
        ok: false,
        detail: 'Extension did not register before_agent_start handler',
      };
    }

    // Verify subagent events are skipped without consuming the main-agent snapshot slot.
    const subResult = await startHandlers[0]!({ is_subagent: true }, { cwd });
    if (subResult !== undefined) {
      return {
        name: 'omp-extension',
        ok: false,
        detail: 'Extension should skip subagent events',
      };
    }

    const mainResult = await startHandlers[0]!({}, { cwd }) as {
      message?: { customType?: string; content?: unknown; display?: boolean };
    } | undefined;

    const content = mainResult?.message?.content;
    if (
      mainResult?.message?.customType !== 'turnless-snapshot'
      || typeof content !== 'string'
      || content.trim().length === 0
    ) {
      return {
        name: 'omp-extension',
        ok: false,
        detail: 'Extension did not return a non-empty turnless-snapshot message',
      };
    }

    const shutdownHandlers = handlers.get('session_shutdown') ?? [];
    for (const handler of shutdownHandlers) {
      await handler({}, { cwd });
    }

    return {
      name: 'omp-extension',
      ok: true,
      detail: `OMP extension emitted ${content.length} chars of snapshot context`,
    };
  } catch (err) {
    return {
      name: 'omp-extension',
      ok: false,
      detail: `Failed to execute OMP extension: ${(err as Error).message}`,
    };
  }
}

/**
 * Install turnless runtime, MCP config, snapshot extension, and routing rules for OMP.
 */
export async function install(opts: OmpAdapterOptions = {}): Promise<AdapterActionResult> {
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
    path.join(paths.distDir, 'snapshot-lib.mjs'),
    paths.installedSnapshotLibPath,
    dryRun,
    actions,
  );

  // Merge mcp.json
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

  // Write OMP extension
  const extensionContent = renderOmpExtension(paths.installedSnapshotLibPath);
  if (dryRun) {
    actions.push(`would write ${paths.extensionPath}`);
  } else {
    writeFileAtomic(paths.extensionPath, extensionContent);
    actions.push(`wrote ${paths.extensionPath}`);
  }

  // Write routing rules
  const rulesContent = renderRoutingRules('omp');
  if (dryRun) {
    actions.push(`would write ${paths.rulesPath}`);
  } else {
    writeFileAtomic(paths.rulesPath, rulesContent);
    actions.push(`wrote ${paths.rulesPath}`);
  }

  return {
    host: 'omp',
    scope: paths.scope,
    dryRun,
    actions,
    paths: {
      runtimeDir: paths.runtimeDir,
      server: paths.installedServerPath,
      snapshotLib: paths.installedSnapshotLibPath,
      mcpConfig: paths.mcpConfigPath,
      extension: paths.extensionPath,
      rules: paths.rulesPath,
    },
  };
}

/**
 * Remove only turnless configuration and runtime artifacts for OMP.
 */
export async function uninstall(opts: OmpAdapterOptions = {}): Promise<AdapterActionResult> {
  const dryRun = Boolean(opts.dryRun);
  const paths = resolvePaths(opts);
  const actions: string[] = [];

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

  if (fs.existsSync(paths.extensionPath)) {
    if (dryRun) {
      actions.push(`would remove ${paths.extensionPath}`);
    } else {
      fs.rmSync(paths.extensionPath, { force: true });
      actions.push(`removed ${paths.extensionPath}`);
    }
  }

  if (fs.existsSync(paths.rulesPath)) {
    if (dryRun) {
      actions.push(`would remove ${paths.rulesPath}`);
    } else {
      fs.rmSync(paths.rulesPath, { force: true });
      actions.push(`removed ${paths.rulesPath}`);
    }
  }

  if (paths.scope === 'user' && fs.existsSync(paths.runtimeDir)) {
    if (dryRun) {
      actions.push(`would remove ${paths.runtimeDir}`);
    } else {
      fs.rmSync(paths.runtimeDir, { recursive: true, force: true });
      actions.push(`removed ${paths.runtimeDir}`);
    }
  }

  return {
    host: 'omp',
    scope: paths.scope,
    dryRun,
    actions,
    paths: {
      runtimeDir: paths.runtimeDir,
      mcpConfig: paths.mcpConfigPath,
      extension: paths.extensionPath,
      rules: paths.rulesPath,
    },
  };
}

/**
 * Verify OMP installation health, MCP tools, and snapshot extension execution.
 */
export async function doctor(opts: OmpAdapterOptions = {}): Promise<DoctorResult> {
  const paths = resolvePaths(opts);
  const checks: DoctorCheck[] = [];

  const requiredFiles = [paths.installedServerPath, paths.installedSnapshotLibPath];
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
    checks.push({
      name: 'mcp-config',
      ok: false,
      detail: (err as Error).message,
    });
  }

  const extExists = fs.existsSync(paths.extensionPath);
  checks.push({
    name: 'extension-file',
    ok: extExists,
    detail: extExists
      ? `Extension exists at ${paths.extensionPath}`
      : `Missing extension at ${paths.extensionPath}`,
  });

  const rulesExists = fs.existsSync(paths.rulesPath) && fs.readFileSync(paths.rulesPath, 'utf8').trim().length > 0;
  checks.push({
    name: 'rules-file',
    ok: rulesExists,
    detail: rulesExists ? `Rules file exists at ${paths.rulesPath}` : `Missing rules file at ${paths.rulesPath}`,
  });

  if (fs.existsSync(paths.installedServerPath)) {
    checks.push(await probeMcpStdio(paths.installedServerPath, paths.cwd));
  } else {
    checks.push({
      name: 'mcp-stdio',
      ok: false,
      detail: `Server binary missing: ${paths.installedServerPath}`,
    });
  }

  if (extExists) {
    checks.push(await probeOmpExtension(paths.extensionPath, paths.cwd));
  } else {
    checks.push({
      name: 'omp-extension',
      ok: false,
      detail: `Extension file missing: ${paths.extensionPath}`,
    });
  }

  return {
    host: 'omp',
    scope: paths.scope,
    ok: checks.every((c) => c.ok),
    checks,
  };
}
