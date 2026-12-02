import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { writeFileAtomic } from '../core/fs-utils.js';
import { renderRoutingRules } from '../rules/routing-rules.js';
import {
  copyRuntimeFile,
  defaultDistDir,
  isPlainObject,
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

export type OmpAdapterOptions = AdapterOptions;
export type { AdapterActionResult, DoctorCheck, DoctorResult };

function resolvePaths(opts: OmpAdapterOptions) {
  const homeDir = path.resolve(opts.homeDir ?? os.homedir());
  const cwd = path.resolve(opts.cwd ?? process.cwd());
  const scope = opts.scope ?? 'user';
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

  removeTurnlessMcpFromJson(paths.mcpConfigPath, dryRun, actions);

  removeFileIfExists(paths.extensionPath, dryRun, actions);
  removeFileIfExists(paths.rulesPath, dryRun, actions);
  removeDirIfUserScope(paths.scope, paths.runtimeDir, dryRun, actions);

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
    checks.push({ name: 'mcp-config', ok: false, detail: (err as Error).message });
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
    checks.push({ name: 'mcp-stdio', ok: false, detail: `Server binary missing: ${paths.installedServerPath}` });
  }

  if (extExists) {
    checks.push(await probeOmpExtension(paths.extensionPath, paths.cwd));
  } else {
    checks.push({ name: 'omp-extension', ok: false, detail: `Extension file missing: ${paths.extensionPath}` });
  }

  return {
    host: 'omp',
    scope: paths.scope,
    ok: checks.every((c) => c.ok),
    checks,
  };
}
