import { parseArgs } from 'node:util';
import * as claudeAdapter from './adapters/claude.js';
import * as cursorAdapter from './adapters/cursor.js';
import * as ompAdapter from './adapters/omp.js';
import { TurnlessMcpServer } from './mcp/server.js';
import { buildWorkspaceSnapshot } from './snapshot/snapshot.js';
import { applyEditsTool } from './tools/apply-edits.js';
import { batchSearchTool } from './tools/batch-search.js';
import { outlineTool } from './tools/outline.js';
import { readRangesTool } from './tools/read-ranges.js';
import { runChecksTool } from './tools/run-checks.js';

const VERSION = '0.1.0';

type SupportedHost = 'claude' | 'cursor' | 'omp';
type Scope = 'user' | 'project';

const ADAPTERS = {
  claude: claudeAdapter,
  cursor: cursorAdapter,
  omp: ompAdapter,
} as const;

function printHelp(): void {
  const text = `turnless v${VERSION} — Fewer turns, fewer tokens for Claude Code, Cursor & OMP

Usage:
  turnless serve [--cwd <dir>]
  turnless mcp [--cwd <dir>]
  turnless install --host claude|cursor|omp [--scope user|project] [--dry-run] [--json] [--cwd <dir>]
  turnless doctor --host claude|cursor|omp [--scope user|project] [--json] [--cwd <dir>]
  turnless uninstall --host claude|cursor|omp [--scope user|project] [--dry-run] [--json] [--cwd <dir>]
  turnless snapshot [--cwd <dir>]
  turnless --version
  turnless --help
`;
  process.stdout.write(text);
}

function parseHost(raw: string | undefined): SupportedHost {
  if (raw === 'claude' || raw === 'cursor' || raw === 'omp') {
    return raw;
  }
  throw new Error(`Invalid or missing --host (${String(raw ?? '')}). Expected: claude | cursor | omp`);
}

function parseScope(raw: string | undefined): Scope {
  if (raw === undefined) return 'user';
  if (raw === 'user' || raw === 'project') {
    return raw;
  }
  throw new Error(`Invalid --scope (${raw}). Expected: user | project`);
}

function formatActionSummary(
  verb: 'install' | 'uninstall',
  result: { host: string; scope: string; dryRun: boolean; actions: string[] },
): string {
  const header = `[turnless ${verb}] host=${result.host} scope=${result.scope}${result.dryRun ? ' (dry-run)' : ''}`;
  const lines = result.actions.length > 0
    ? result.actions.map((a) => `  - ${a}`)
    : ['  - no changes needed'];
  return `${header}\n${lines.join('\n')}\n`;
}

function formatDoctorSummary(result: {
  host: string;
  scope: string;
  ok: boolean;
  checks: Array<{ name: string; ok: boolean; detail: string }>;
}): string {
  const header = `[turnless doctor] host=${result.host} scope=${result.scope} status=${result.ok ? 'PASS' : 'FAIL'}`;
  const lines = result.checks.map((c) => `  [${c.ok ? 'OK' : 'FAIL'}] ${c.name}: ${c.detail}`);
  return `${header}\n${lines.join('\n')}\n`;
}

async function main(): Promise<void> {
  const parsed = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      host: { type: 'string' },
      scope: { type: 'string' },
      cwd: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      stdio: { type: 'boolean', default: false },
      version: { type: 'boolean', short: 'v', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  const { values, positionals } = parsed;

  if (values.version) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }

  const command = positionals[0];
  if (values.help || !command) {
    printHelp();
    return;
  }

  const cwd = values.cwd ?? process.cwd();

  if (command === 'serve' || command === 'mcp') {
    const server = new TurnlessMcpServer(cwd);
    server.registerTool(batchSearchTool);
    server.registerTool(outlineTool);
    server.registerTool(readRangesTool);
    server.registerTool(applyEditsTool);
    server.registerTool(runChecksTool);
    server.startStdio();
    return;
  }

  if (command === 'snapshot') {
    process.stdout.write(`${buildWorkspaceSnapshot(cwd)}\n`);
    return;
  }

  if (command === 'install' || command === 'uninstall' || command === 'doctor') {
    const host = parseHost(values.host);
    const scope = parseScope(values.scope);
    const adapter = ADAPTERS[host];
    const adapterOpts = {
      cwd,
      scope,
      dryRun: Boolean(values['dry-run']),
    };

    if (command === 'install') {
      const result = await adapter.install(adapterOpts);
      process.stdout.write(
        values.json ? `${JSON.stringify(result, null, 2)}\n` : formatActionSummary('install', result),
      );
      return;
    }

    if (command === 'uninstall') {
      const result = await adapter.uninstall(adapterOpts);
      process.stdout.write(
        values.json ? `${JSON.stringify(result, null, 2)}\n` : formatActionSummary('uninstall', result),
      );
      return;
    }

    const report = await adapter.doctor({ cwd, scope });
    process.stdout.write(
      values.json ? `${JSON.stringify(report, null, 2)}\n` : formatDoctorSummary(report),
    );
    if (!report.ok) {
      process.exitCode = 1;
    }
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`turnless error: ${message}\n`);
  process.exitCode = 1;
});
