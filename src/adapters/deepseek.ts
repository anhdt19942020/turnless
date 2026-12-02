import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { renderRoutingRules } from '../rules/routing-rules.js';
import { hasCordisTurnlessEntry, removeCordisPatchFile, upsertCordisPatchFile } from './cordis-patch.js';
import { hasManagedBlock, removeManagedBlockFile, upsertManagedBlockFile } from './managed-block.js';
import {
  copyRuntimeFile,
  defaultDistDir,
  probeMcpStdio,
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

  const runtimeDir = path.join(homeDir, '.turnless', 'hosts', 'deepseek');
  const installedServerPath = path.join(runtimeDir, 'server.mjs');

  const envDshHome = opts.dshHome
    ? path.resolve(opts.dshHome)
    : (!opts.homeDir && process.env.DSH_HOME?.trim()
      ? path.resolve(process.env.DSH_HOME.trim())
      : path.join(homeDir, '.dsh'));

  const dshBase = scope === 'project'
    ? path.join(cwd, '.dsh')
    : envDshHome;

  const patchPath = path.join(dshBase, 'cordis.patch.yml');
  const rulesPath = scope === 'project'
    ? path.join(cwd, 'AGENTS.md')
    : path.join(dshBase, 'AGENTS.md');

  return {
    homeDir,
    cwd,
    scope,
    distDir,
    runtimeDir,
    installedServerPath,
    patchPath,
    rulesPath,
  };
}

/**
 * Install turnless runtime, Cordis MCP patch entry (`cordis.patch.yml`), and managed AGENTS.md block
 * for DeepSeek Harness (`dsh`). Passes `--snapshot-instructions` so dsh injects the workspace
 * snapshot natively into `ctx.systemPrompt` via MCP `initialize.instructions`.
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

  upsertCordisPatchFile(paths.patchPath, paths.installedServerPath, dryRun, actions);
  upsertManagedBlockFile(paths.rulesPath, renderRoutingRules('deepseek'), dryRun, actions);

  if (paths.scope === 'project') {
    actions.push('note: pass --patch .dsh/cordis.patch.yml when booting dsh for project-scoped MCP');
  }

  return {
    host: 'deepseek',
    scope: paths.scope,
    dryRun,
    actions,
    paths: {
      runtimeDir: paths.runtimeDir,
      server: paths.installedServerPath,
      mcpConfig: paths.patchPath,
      rules: paths.rulesPath,
    },
  };
}

/**
 * Remove only turnless entries from DeepSeek Harness cordis.patch.yml and AGENTS.md.
 */
export async function uninstall(opts: AdapterOptions = {}): Promise<AdapterActionResult> {
  const dryRun = Boolean(opts.dryRun);
  const paths = resolvePaths(opts);
  const actions: string[] = [];

  removeCordisPatchFile(paths.patchPath, dryRun, actions);
  removeManagedBlockFile(paths.rulesPath, dryRun, actions);
  removeDirIfUserScope(paths.scope, paths.runtimeDir, dryRun, actions);

  return {
    host: 'deepseek',
    scope: paths.scope,
    dryRun,
    actions,
    paths: {
      runtimeDir: paths.runtimeDir,
      mcpConfig: paths.patchPath,
      rules: paths.rulesPath,
    },
  };
}

/**
 * Verify DeepSeek Harness installation health, cordis.patch.yml entry, AGENTS.md,
 * and MCP stdio + initialize.instructions workspace snapshot delivery.
 */
export async function doctor(opts: AdapterOptions = {}): Promise<DoctorResult> {
  const paths = resolvePaths(opts);
  const checks: DoctorCheck[] = [];

  const serverExists = fs.existsSync(paths.installedServerPath);
  checks.push({
    name: 'runtime-files',
    ok: serverExists,
    detail: serverExists
      ? `Server binary exists at ${paths.installedServerPath}`
      : `Missing server binary: ${paths.installedServerPath}`,
  });

  let patchOk = false;
  try {
    const rawYaml = fs.existsSync(paths.patchPath) ? fs.readFileSync(paths.patchPath, 'utf8') : '';
    patchOk = hasCordisTurnlessEntry(rawYaml);
    checks.push({
      name: 'mcp-config',
      ok: patchOk,
      detail: patchOk
        ? `Found mcp-turnless (@deepseek-ai/dsh-mcp-client) in ${paths.patchPath}`
        : `Missing mcp-turnless entry in ${paths.patchPath}`,
    });
  } catch (err) {
    checks.push({ name: 'mcp-config', ok: false, detail: (err as Error).message });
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

  if (serverExists) {
    checks.push(
      await probeMcpStdio(paths.installedServerPath, paths.cwd, {
        extraArgs: ['--snapshot-instructions'],
        expectInstructions: true,
      }),
    );
  } else {
    checks.push({ name: 'mcp-stdio', ok: false, detail: `Server binary missing: ${paths.installedServerPath}` });
  }

  const snapshotOk = serverExists && patchOk;
  checks.push({
    name: 'session-start-snapshot',
    ok: snapshotOk,
    detail: snapshotOk
      ? 'Delivered natively via MCP initialize.instructions into dsh systemPrompt (mcp:turnless); no external hook bridge required'
      : 'Session-start snapshot unavailable until runtime-files and mcp-config checks pass',
  });

  return {
    host: 'deepseek',
    scope: paths.scope,
    ok: checks.every((c) => c.ok),
    checks,
  };
}
