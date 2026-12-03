import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { writeFileAtomic } from '../core/fs-utils.js';
import { renderRoutingRules } from '../rules/routing-rules.js';
import { hasManagedBlock, removeManagedBlockFile, upsertManagedBlockFile } from './managed-block.js';
import {
  copyRuntimeFile,
  defaultDistDir,
  isPlainObject,
  probeMcpStdio,
  readJsonRecord,
  removeDirIfUserScope,
  removeFileIfExists,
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

  const runtimeDir = path.join(homeDir, '.turnless', 'hosts', 'opencode');
  const installedServerPath = path.join(runtimeDir, 'server.mjs');
  const installedSnapshotLibPath = path.join(runtimeDir, 'snapshot-lib.mjs');

  const opencodeBase = scope === 'project'
    ? cwd
    : path.join(homeDir, '.config', 'opencode');

  const mcpConfigPath = path.join(opencodeBase, 'opencode.json');
  const pluginDir = scope === 'project'
    ? path.join(cwd, '.opencode', 'plugins')
    : path.join(opencodeBase, 'plugins');
  const pluginPath = path.join(pluginDir, 'turnless-snapshot.js');
  const rulesPath = path.join(opencodeBase, 'AGENTS.md');

  return {
    homeDir,
    cwd,
    scope,
    distDir,
    runtimeDir,
    installedServerPath,
    installedSnapshotLibPath,
    mcpConfigPath,
    pluginPath,
    rulesPath,
  };
}

function renderOpenCodePlugin(snapshotLibPath: string): string {
  const importUrl = pathToFileURL(snapshotLibPath).href;
  return `import { buildWorkspaceSnapshot } from ${JSON.stringify(importUrl)};

export default async function turnlessSnapshotPlugin(context) {
  const seenSessions = new Set();

  return {
    'experimental.chat.system.transform': async (input, output) => {
      try {
        const sid = typeof input?.sessionID === 'string' && input.sessionID.length > 0
          ? input.sessionID
          : '__default__';
        if (seenSessions.has(sid)) return;
        if (seenSessions.size > 200) seenSessions.clear();
        seenSessions.add(sid);

        const workspaceCwd = typeof context?.directory === 'string' && context.directory.length > 0
          ? context.directory
          : (typeof context?.worktree === 'string' && context.worktree.length > 0
            ? context.worktree
            : process.cwd());

        const snapshot = buildWorkspaceSnapshot(workspaceCwd);
        if (!snapshot || !output) return;

        if (Array.isArray(output.system)) {
          output.system.push(snapshot);
        } else if (typeof output.system === 'string') {
          output.system = output.system.length > 0 ? \`\${output.system}\\n\\n\${snapshot}\` : snapshot;
        }
      } catch {
        // Fail-open: never break chat loop if snapshot fails.
      }
    },
  };
}
`;
}

async function probeOpenCodePlugin(pluginPath: string, cwd: string): Promise<DoctorCheck> {
  try {
    const pluginUrl = `${pathToFileURL(pluginPath).href}?t=${Date.now()}`;
    const mod = await import(pluginUrl) as { default?: unknown };
    if (typeof mod.default !== 'function') {
      return {
        name: 'opencode-plugin',
        ok: false,
        detail: `Plugin ${pluginPath} does not export a default function`,
      };
    }

    const hooks = await (mod.default as (ctx: { directory: string }) => Promise<Record<string, unknown>>)({
      directory: cwd,
    });
    const transform = hooks['experimental.chat.system.transform'];
    if (typeof transform !== 'function') {
      return {
        name: 'opencode-plugin',
        ok: false,
        detail: 'Plugin missing experimental.chat.system.transform hook',
      };
    }

    const arrayOutput = { system: [] as string[] };
    await (transform as (input: { sessionID: string }, output: { system: string[] }) => Promise<void>)(
      { sessionID: 'doctor-array' },
      arrayOutput,
    );
    if (arrayOutput.system.length !== 1 || !arrayOutput.system[0]?.includes('turnless workspace snapshot')) {
      return {
        name: 'opencode-plugin',
        ok: false,
        detail: 'Plugin did not inject workspace snapshot into array output.system',
      };
    }

    // Verify duplicate transform on same session does not re-inject.
    await (transform as (input: { sessionID: string }, output: { system: string[] }) => Promise<void>)(
      { sessionID: 'doctor-array' },
      arrayOutput,
    );
    if (arrayOutput.system.length !== 1) {
      return {
        name: 'opencode-plugin',
        ok: false,
        detail: 'Plugin injected duplicate snapshot for the same sessionID',
      };
    }

    const stringOutput = { system: 'base' };
    await (transform as (input: { sessionID: string }, output: { system: string }) => Promise<void>)(
      { sessionID: 'doctor-string' },
      stringOutput,
    );
    if (!stringOutput.system.includes('turnless workspace snapshot')) {
      return {
        name: 'opencode-plugin',
        ok: false,
        detail: 'Plugin did not inject workspace snapshot into string output.system',
      };
    }

    return {
      name: 'opencode-plugin',
      ok: true,
      detail: `OpenCode plugin emitted ${arrayOutput.system[0]!.length} chars of snapshot context`,
    };
  } catch (err) {
    return {
      name: 'opencode-plugin',
      ok: false,
      detail: `Failed to execute OpenCode plugin: ${(err as Error).message}`,
    };
  }
}

/**
 * Install turnless runtime, opencode.json local MCP entry, snapshot plugin, and managed AGENTS.md block.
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
    path.join(paths.distDir, 'snapshot-lib.mjs'),
    paths.installedSnapshotLibPath,
    dryRun,
    actions,
  );

  // Merge opencode.json using OpenCode v2 schema `mcp.servers.<name>` with type: "local" and unified command array.
  const { data: opencodeData } = readJsonRecord(paths.mcpConfigPath);
  const existingMcp = isPlainObject(opencodeData.mcp) ? { ...opencodeData.mcp } : {};
  const existingServers = isPlainObject(existingMcp.servers) ? { ...existingMcp.servers } : {};
  existingServers.turnless = {
    type: 'local',
    command: ['node', paths.installedServerPath],
  };
  existingMcp.servers = existingServers;
  writeJsonMerged(
    paths.mcpConfigPath,
    { ...opencodeData, mcp: existingMcp },
    dryRun,
    actions,
  );

  const pluginContent = renderOpenCodePlugin(paths.installedSnapshotLibPath);
  if (dryRun) {
    actions.push(`would write ${paths.pluginPath}`);
  } else {
    writeFileAtomic(paths.pluginPath, pluginContent);
    actions.push(`wrote ${paths.pluginPath}`);
  }

  upsertManagedBlockFile(paths.rulesPath, renderRoutingRules('opencode'), dryRun, actions);

  return {
    host: 'opencode',
    scope: paths.scope,
    dryRun,
    actions,
    paths: {
      runtimeDir: paths.runtimeDir,
      server: paths.installedServerPath,
      snapshotLib: paths.installedSnapshotLibPath,
      mcpConfig: paths.mcpConfigPath,
      plugin: paths.pluginPath,
      rules: paths.rulesPath,
    },
  };
}

/**
 * Remove only turnless entries from opencode.json, plugin file, and AGENTS.md.
 */
export async function uninstall(opts: AdapterOptions = {}): Promise<AdapterActionResult> {
  const dryRun = Boolean(opts.dryRun);
  const paths = resolvePaths(opts);
  const actions: string[] = [];

  if (fs.existsSync(paths.mcpConfigPath)) {
    const { data: opencodeData } = readJsonRecord(paths.mcpConfigPath);
    if (isPlainObject(opencodeData.mcp)) {
      const nextMcp: Record<string, unknown> = { ...opencodeData.mcp };
      let changed = false;

      if (isPlainObject(nextMcp.servers) && 'turnless' in nextMcp.servers) {
        const nextServers = { ...nextMcp.servers };
        delete nextServers.turnless;
        if (Object.keys(nextServers).length > 0) {
          nextMcp.servers = nextServers;
        } else {
          delete nextMcp.servers;
        }
        changed = true;
      }

      if ('turnless' in nextMcp) {
        delete nextMcp.turnless;
        changed = true;
      }

      if (changed) {
        const nextConfig: Record<string, unknown> = { ...opencodeData };
        if (Object.keys(nextMcp).length > 0) {
          nextConfig.mcp = nextMcp;
        } else {
          delete nextConfig.mcp;
        }
        writeJsonMerged(paths.mcpConfigPath, nextConfig, dryRun, actions);
      }
    }
  }

  removeFileIfExists(paths.pluginPath, dryRun, actions);
  removeManagedBlockFile(paths.rulesPath, dryRun, actions);
  removeDirIfUserScope(paths.scope, paths.runtimeDir, dryRun, actions);

  return {
    host: 'opencode',
    scope: paths.scope,
    dryRun,
    actions,
    paths: {
      runtimeDir: paths.runtimeDir,
      mcpConfig: paths.mcpConfigPath,
      plugin: paths.pluginPath,
      rules: paths.rulesPath,
    },
  };
}

/**
 * Verify OpenCode installation health, opencode.json MCP entry, plugin hook, AGENTS.md, and stdio server.
 */
export async function doctor(opts: AdapterOptions = {}): Promise<DoctorResult> {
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
    const servers = exists && isPlainObject(data.mcp) && isPlainObject(data.mcp.servers)
      ? data.mcp.servers
      : undefined;
    const entry = servers ? servers.turnless : undefined;
    const hasMcp = isPlainObject(entry)
      && entry.type === 'local'
      && Array.isArray(entry.command)
      && entry.command.length > 0;
    checks.push({
      name: 'mcp-config',
      ok: hasMcp,
      detail: hasMcp
        ? `Found mcp.servers.turnless (type: local) in ${paths.mcpConfigPath}`
        : `Missing valid mcp.servers.turnless in ${paths.mcpConfigPath}`,
    });
  } catch (err) {
    checks.push({ name: 'mcp-config', ok: false, detail: (err as Error).message });
  }

  const pluginExists = fs.existsSync(paths.pluginPath);
  checks.push({
    name: 'plugin-file',
    ok: pluginExists,
    detail: pluginExists ? `Plugin exists at ${paths.pluginPath}` : `Missing plugin at ${paths.pluginPath}`,
  });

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

  if (pluginExists) {
    checks.push(await probeOpenCodePlugin(paths.pluginPath, paths.cwd));
  } else {
    checks.push({ name: 'opencode-plugin', ok: false, detail: `Plugin missing: ${paths.pluginPath}` });
  }

  return {
    host: 'opencode',
    scope: paths.scope,
    ok: checks.every((c) => c.ok),
    checks,
  };
}
