import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildWorkspaceSnapshot } from '../src/snapshot/snapshot.js';
import { createFixtureRepo } from './fixture-repo.js';
import { assertSanitizedReport } from './offline-analyze.js';

export const BENCHMARK_TASK_IDS = [
  't1-symbol-audit',
  't2-cross-file-rename',
  't3-bugfix-and-verify',
  't4-multi-check-triage',
  't5-add-feature-endpoint',
  't6-config-and-git-inspect',
] as const;

export type BenchmarkTaskId = (typeof BENCHMARK_TASK_IDS)[number];

export interface TaskValidationResult {
  passed: boolean;
  reason?: string;
}

export interface LiveTaskSpec {
  id: BenchmarkTaskId;
  prompt: string;
  setup: (repoDir: string) => void;
  validate: (repoDir: string, finalResultText: string, toolEnv: NodeJS.ProcessEnv) => TaskValidationResult;
}

export type LiveComparisonMode = 'control-vs-turnless' | 'ab-servers';

export interface ToolCallBreakdown {
  totalToolCalls: number;
  batchSearchCalls: number;
  batchOutlineCalls: number;
  batchReadCalls: number;
  batchEditCalls: number;
  batchCheckCalls: number;
  readOutlineCalls: number;
  readOutlineRate: number;
  nativeReadCalls: number;
  readOutlineShareOfReads: number;
  byTool: Record<string, number>;
}

export interface MetricDispersion {
  count: number;
  mean: number;
  median: number;
  min: number;
  max: number;
  stddev: number;
}

export interface ArmRunMetrics {
  repeatIndex: number;
  passed: boolean;
  numTurns: number;
  durationMs: number;
  totalCostUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  toolCalls: ToolCallBreakdown;
}

export interface ArmAggregateMetrics {
  passed: number;
  repeats: number;
  passRate: number;
  turns: MetricDispersion;
  durationMs: MetricDispersion;
  totalCostUsd: MetricDispersion;
  inputTokens: MetricDispersion;
  outputTokens: MetricDispersion;
  cacheReadInputTokens: MetricDispersion;
  toolCalls: ToolCallBreakdown;
  runs: ArmRunMetrics[];
}

export interface PairedTaskResult {
  taskId: BenchmarkTaskId;
  baseline: ArmAggregateMetrics;
  candidate: ArmAggregateMetrics;
  delta: {
    turnsSavedMean: number;
    turnsSavedPct: number;
    durationSavedMsMean: number;
    costSavedUsdMean: number;
    cacheReadDeltaMean: number;
    readOutlineRateDelta: number;
  };
}

export interface RepeatTotals {
  repeatIndex: number;
  baselinePassed: number;
  candidatePassed: number;
  baselineTurns: number;
  candidateTurns: number;
  baselineDurationMs: number;
  candidateDurationMs: number;
  baselineCostUsd: number;
  candidateCostUsd: number;
  baselineCacheReadInputTokens: number;
  candidateCacheReadInputTokens: number;
  baselineReadOutlineCalls: number;
  candidateReadOutlineCalls: number;
  baselineTotalToolCalls: number;
  candidateTotalToolCalls: number;
}

export interface LiveAbReport {
  schemaVersion: number;
  generatedAt: string;
  host: LiveBenchmarkHost;
  comparisonMode: LiveComparisonMode;
  claudeMode: boolean;
  repeats: number;
  tasksRun: number;
  armLabels: {
    baseline: string;
    candidate: string;
  };
  summary: {
    totalRunsPerArm: number;
    baselinePassed: number;
    candidatePassed: number;
    baselinePassRate: number;
    candidatePassRate: number;
    baselineTurns: MetricDispersion;
    candidateTurns: MetricDispersion;
    turnsSavedMean: number;
    turnsSavedPct: number;
    baselineDurationMs: MetricDispersion;
    candidateDurationMs: MetricDispersion;
    durationSavedMsMean: number;
    baselineCostUsd: MetricDispersion;
    candidateCostUsd: MetricDispersion;
    totalSpendUsd: number;
    costSavedUsdMean: number;
    costSavedPct: number;
    baselineCacheReadInputTokens: MetricDispersion;
    candidateCacheReadInputTokens: MetricDispersion;
    cacheReadDeltaMean: number;
    baselineToolCalls: ToolCallBreakdown;
    candidateToolCalls: ToolCallBreakdown;
    readOutlineRateDelta: number;
    repeatTotals: RepeatTotals[];
  };
  tasks: PairedTaskResult[];
}

export interface ParsedClaudeJson {
  resultText: string;
  isError: boolean;
  numTurns: number;
  durationMs: number;
  totalCostUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  toolCallCounts: Record<string, number>;
}

export const TURN_ROUTING_INSTRUCTIONS = [
  'Turnless MCP routing rules:',
  '1. Prefer turnless MCP tools over multiple serial Read/Grep/Glob/Bash calls:',
  '   - batch_search: combine 2+ text/regex/glob/fuzzy/read-only git queries into 1 call.',
  '   - batch_outline: inspect file symbols and line ranges before reading.',
  '   - batch_read: read targeted line ranges or named symbols across multiple files in 1 call.',
  '   - batch_edit: apply atomic multi-file edits with optional inline verify command.',
  '   - batch_check: run concurrent verification commands (typecheck, lint, test) in 1 call.',
  '2. Start directly from the workspace snapshot below instead of running exploratory ls/git status first.',
].join('\n');

export type LiveBenchmarkHost = 'claude' | 'codex';

export const DEFAULT_LIVE_AB_REPEATS = 3;

export function buildMcpConfigPayload(options: {
  host: LiveBenchmarkHost;
  serverEntryPath?: string;
  claudeMode?: boolean;
  extraServerArgs?: readonly string[];
}): { mcpServers: Record<string, { command: string; args: string[] }> } {
  if (!options.serverEntryPath) {
    return { mcpServers: {} };
  }
  const useClaudeFlag = options.claudeMode ?? options.host === 'claude';
  const args = [options.serverEntryPath];
  if (useClaudeFlag) {
    args.push('--claude');
  }
  for (const extra of options.extraServerArgs ?? []) {
    if (extra && !args.includes(extra)) {
      args.push(extra);
    }
  }
  return {
    mcpServers: {
      turnless: {
        command: 'node',
        args,
      },
    },
  };
}

export function buildArmSystemPrompt(options: {
  comparisonMode: LiveComparisonMode;
  arm: 'baseline' | 'candidate';
  repoDir: string;
  includeRoutingInstructions?: boolean;
}): string | undefined {
  if (options.comparisonMode === 'control-vs-turnless') {
    if (options.arm === 'baseline') {
      return undefined;
    }
    const snapshot = buildWorkspaceSnapshot(options.repoDir);
    return options.includeRoutingInstructions === false
      ? snapshot
      : `${TURN_ROUTING_INSTRUCTIONS}\n\n${snapshot}`;
  }
  const snapshot = buildWorkspaceSnapshot(options.repoDir);
  return options.includeRoutingInstructions === true
    ? `${TURN_ROUTING_INSTRUCTIONS}\n\n${snapshot}`
    : snapshot;
}

export function buildLiveArmCommand(options: {
  host: LiveBenchmarkHost;
  prompt: string;
  mcpConfigPath: string;
  systemPrompt?: string;
}): { bin: string; args: string[] } {
  if (options.host === 'codex') {
    const combinedPrompt = options.systemPrompt
      ? `${options.systemPrompt}\n\nTask:\n${options.prompt}`
      : options.prompt;
    return {
      bin: 'codex',
      args: [
        'exec',
        '-s',
        'workspace-write',
        '--ephemeral',
        '--json',
        '--skip-git-repo-check',
        combinedPrompt,
      ],
    };
  }
  const args = [
    '-p',
    options.prompt,
    '--output-format',
    'stream-json',
    '--verbose',
    '--no-session-persistence',
    '--permission-mode',
    'bypassPermissions',
    '--strict-mcp-config',
    '--mcp-config',
    options.mcpConfigPath,
  ];
  if (options.systemPrompt) {
    args.push('--append-system-prompt', options.systemPrompt);
  }
  return { bin: 'claude', args };
}

function roundOneDecimal(value: number): number {
  return Math.round(value * 10) / 10;
}

function roundFourDecimals(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function roundSixDecimals(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

export function computeDispersion(
  values: readonly number[],
  roundFn: (v: number) => number = roundSixDecimals,
): MetricDispersion {
  const count = values.length;
  if (count === 0) {
    return { count: 0, mean: 0, median: 0, min: 0, max: 0, stddev: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const mean = sum / count;
  const mid = Math.floor(count / 2);
  const median = count % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  const variance = count > 1
    ? sorted.reduce((acc, v) => acc + (v - mean) ** 2, 0) / (count - 1)
    : 0;
  return {
    count,
    mean: roundFn(mean),
    median: roundFn(median),
    min: roundFn(sorted[0]!),
    max: roundFn(sorted[count - 1]!),
    stddev: roundFn(Math.sqrt(variance)),
  };
}

function matchesTurnlessTool(toolName: string, shortName: string): boolean {
  return toolName === shortName || toolName.endsWith(`__${shortName}`);
}

export function summarizeToolCalls(counts: Readonly<Record<string, number>>): ToolCallBreakdown {
  const sortedEntries = Object.entries(counts)
    .filter(([, n]) => Number.isFinite(n) && n > 0)
    .sort(([a], [b]) => a.localeCompare(b));
  const byTool = Object.fromEntries(sortedEntries);
  const totalToolCalls = sortedEntries.reduce((acc, [, n]) => acc + n, 0);
  const countMatching = (shortName: string): number =>
    sortedEntries.reduce((acc, [name, n]) => (matchesTurnlessTool(name, shortName) ? acc + n : acc), 0);

  const batchSearchCalls = countMatching('batch_search');
  const batchOutlineCalls = countMatching('batch_outline');
  const batchReadCalls = countMatching('batch_read');
  const batchEditCalls = countMatching('batch_edit');
  const batchCheckCalls = countMatching('batch_check');
  const readOutlineCalls = batchReadCalls + batchOutlineCalls;
  const nativeReadCalls = sortedEntries.reduce(
    (acc, [name, n]) => (name.toLowerCase() === 'read' ? acc + n : acc),
    0,
  );
  const readOpsTotal = readOutlineCalls + nativeReadCalls;

  return {
    totalToolCalls,
    batchSearchCalls,
    batchOutlineCalls,
    batchReadCalls,
    batchEditCalls,
    batchCheckCalls,
    readOutlineCalls,
    readOutlineRate: totalToolCalls > 0 ? roundFourDecimals(readOutlineCalls / totalToolCalls) : 0,
    nativeReadCalls,
    readOutlineShareOfReads: readOpsTotal > 0 ? roundFourDecimals(readOutlineCalls / readOpsTotal) : 0,
    byTool,
  };
}

export function mergeToolCallCounts(countsList: readonly Readonly<Record<string, number>>[]): Record<string, number> {
  const merged: Record<string, number> = {};
  for (const counts of countsList) {
    for (const [name, count] of Object.entries(counts)) {
      if (Number.isFinite(count) && count > 0) {
        merged[name] = (merged[name] ?? 0) + count;
      }
    }
  }
  return merged;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function asNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function runRepoCommand(
  cmd: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): { ok: boolean; output: string } {
  try {
    const out = execFileSync(cmd, [...args], {
      cwd,
      env,
      encoding: 'utf8',
      timeout: 30000,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    return { ok: true, output: out };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      output: `${e.stdout ?? ''}\n${e.stderr ?? ''}\n${e.message ?? ''}`.trim(),
    };
  }
}

function resolveTscScript(): string | null {
  const candidates = [
    path.resolve(process.cwd(), 'node_modules', 'typescript', 'bin', 'tsc'),
    path.resolve(import.meta.dirname, '..', 'node_modules', 'typescript', 'bin', 'tsc'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function checkTestsAndTypecheck(repoDir: string, env: NodeJS.ProcessEnv): TaskValidationResult {
  const tscScript = resolveTscScript();
  if (tscScript) {
    const tscRes = runRepoCommand(process.execPath, [tscScript], repoDir, env);
    if (!tscRes.ok) {
      return { passed: false, reason: 'tsc failed' };
    }
  } else {
    const tscBin = process.platform === 'win32' ? 'tsc.cmd' : 'tsc';
    const tscRes = runRepoCommand(tscBin, [], repoDir, env);
    if (!tscRes.ok) {
      return { passed: false, reason: 'tsc failed' };
    }
  }
  const testFiles = fs
    .readdirSync(path.join(repoDir, 'tests'))
    .filter((name) => name.endsWith('.test.mjs'))
    .sort()
    .map((name) => `tests/${name}`);
  const testRes = runRepoCommand(process.execPath, ['--test', ...testFiles], repoDir, env);
  if (!testRes.ok) {
    return { passed: false, reason: 'node --test failed' };
  }
  return { passed: true };
}

function readAllRepoTsAndTestFiles(repoDir: string): Array<{ relPath: string; content: string }> {
  const results: Array<{ relPath: string; content: string }> = [];
  const stack = [repoDir];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (!entry.isFile()) continue;
      if (entry.name.endsWith('.ts') || entry.name.endsWith('.mjs')) {
        results.push({
          relPath: path.relative(repoDir, full).replace(/\\/g, '/'),
          content: fs.readFileSync(full, 'utf8'),
        });
      }
    }
  }
  return results;
}

export function buildLiveAbTasks(): LiveTaskSpec[] {
  return [
    {
      id: 't1-symbol-audit',
      prompt:
        'Audit all modules under `src/handlers/` and `src/errors.ts`. List every exported `handle*` function and every exported `ERR_*` constant with its file path and line range, without modifying any files.',
      setup: () => {},
      validate: (_repoDir, finalResultText) => {
        const requiredSymbols = [
          'handleCreateOrder',
          'handleCancelOrder',
          'handleIssueInvoice',
          'handleVoidInvoice',
          'handleCheckQuota',
          'ERR_INVALID_INPUT',
          'ERR_NOT_FOUND',
          'ERR_QUOTA_EXCEEDED',
          'ERR_CONFLICT',
        ];
        const missing = requiredSymbols.filter((sym) => !finalResultText.includes(sym));
        if (missing.length > 0) {
          return { passed: false, reason: `Missing symbols: ${missing.join(', ')}` };
        }
        if (!/\b\d+\b/.test(finalResultText)) {
          return { passed: false, reason: 'Missing line numbers in audit output' };
        }
        return { passed: true };
      },
    },
    {
      id: 't2-cross-file-rename',
      prompt:
        'Rename `formatRecordId` to `buildRecordKey` in `src/utils/format.ts` and update every import and call site across `src/` and `tests/`. Run `npm test` and `npm run typecheck` to verify everything passes.',
      setup: () => {},
      validate: (repoDir, _text, env) => {
        const files = readAllRepoTsAndTestFiles(repoDir);
        for (const file of files) {
          if (file.content.includes('formatRecordId')) {
            return { passed: false, reason: `Unrenamed formatRecordId remains in ${file.relPath}` };
          }
        }
        const expectedFiles = [
          'src/utils/format.ts',
          'src/handlers/orders.ts',
          'src/handlers/invoices.ts',
          'src/services/audit.ts',
          'tests/handlers.test.mjs',
        ];
        for (const rel of expectedFiles) {
          const content = fs.readFileSync(path.join(repoDir, rel), 'utf8');
          if (!content.includes('buildRecordKey')) {
            return { passed: false, reason: `Missing buildRecordKey in ${rel}` };
          }
        }
        return checkTestsAndTypecheck(repoDir, env);
      },
    },
    {
      id: 't3-bugfix-and-verify',
      prompt:
        'Two tests are failing due to off-by-one bugs in `src/utils/paginate.ts` and `src/handlers/quotas.ts`. Find and fix both bugs, then run `npm test` and `npm run typecheck` to confirm all tests pass.',
      setup: (repoDir) => {
        const paginatePath = path.join(repoDir, 'src/utils/paginate.ts');
        const paginateSrc = fs.readFileSync(paginatePath, 'utf8');
        fs.writeFileSync(
          paginatePath,
          paginateSrc.replace('const start = (page - 1) * pageSize;', 'const start = page * pageSize;'),
          'utf8',
        );

        const quotasPath = path.join(repoDir, 'src/handlers/quotas.ts');
        const quotasSrc = fs.readFileSync(quotasPath, 'utf8');
        fs.writeFileSync(
          quotasPath,
          quotasSrc.replace('if (used >= limit) {', 'if (used > limit) {'),
          'utf8',
        );
      },
      validate: (repoDir, _text, env) => checkTestsAndTypecheck(repoDir, env),
    },
    {
      id: 't4-multi-check-triage',
      prompt:
        'Run `npm run typecheck`, `npm run lint`, and `npm test` without modifying any files. Summarize every failure with its check name, file path, and line number.',
      setup: (repoDir) => {
        const auditPath = path.join(repoDir, 'src/services/audit.ts');
        const auditSrc = fs.readFileSync(auditPath, 'utf8');
        fs.writeFileSync(
          auditPath,
          auditSrc.replace('schemaVersion: CONFIG_SCHEMA_VERSION,', 'schemaVersion: String(CONFIG_SCHEMA_VERSION),'),
          'utf8',
        );

        const amountPath = path.join(repoDir, 'src/validators/amount.ts');
        const amountSrc = fs.readFileSync(amountPath, 'utf8');
        fs.writeFileSync(
          amountPath,
          amountSrc.replace(
            'export function assertPositiveCents(amountCents: number): number {',
            "export function assertPositiveCents(amountCents: number): number {\n  console.log('debug amount');",
          ),
          'utf8',
        );

        const cfgTestPath = path.join(repoDir, 'tests/config.test.mjs');
        const cfgTestSrc = fs.readFileSync(cfgTestPath, 'utf8');
        fs.writeFileSync(
          cfgTestPath,
          cfgTestSrc.replace('assert.equal(cfg.maxBatchSize, 10);', 'assert.equal(cfg.maxBatchSize, 999);'),
          'utf8',
        );
      },
      validate: (_repoDir, finalResultText) => {
        const lower = finalResultText.toLowerCase();
        const required = ['audit.ts', 'amount.ts', 'config.test.mjs'];
        const missing = required.filter((name) => !lower.includes(name));
        if (missing.length > 0) {
          return { passed: false, reason: `Missing failing files in triage report: ${missing.join(', ')}` };
        }
        return { passed: true };
      },
    },
    {
      id: 't5-add-feature-endpoint',
      prompt:
        "Add `export function validateCurrencyCode(code: string): string` to `src/validators/amount.ts` that trims and uppercases `code`, accepts only `'USD'`, `'EUR'`, or `'VND'`, and throws `AppError(ERR_INVALID_INPUT, ...)` otherwise. Wire it into `handleCreateOrder` (`src/handlers/orders.ts`) and `handleIssueInvoice` (`src/handlers/invoices.ts`) via an optional 3rd parameter `currency = 'USD'` (include `currency` on each returned record). Add tests in `tests/paginate.test.mjs` for valid and invalid currency codes, then run `npm run typecheck` and `npm test`.",
      setup: () => {},
      validate: (repoDir, _text, env) => {
        const validatorSrc = fs.readFileSync(path.join(repoDir, 'src/validators/amount.ts'), 'utf8');
        const ordersSrc = fs.readFileSync(path.join(repoDir, 'src/handlers/orders.ts'), 'utf8');
        const invoicesSrc = fs.readFileSync(path.join(repoDir, 'src/handlers/invoices.ts'), 'utf8');
        const testSrc = fs.readFileSync(path.join(repoDir, 'tests/paginate.test.mjs'), 'utf8');
        if (
          !validatorSrc.includes('validateCurrencyCode') ||
          !ordersSrc.includes('validateCurrencyCode') ||
          !invoicesSrc.includes('validateCurrencyCode') ||
          !testSrc.includes('validateCurrencyCode')
        ) {
          return { passed: false, reason: 'validateCurrencyCode not wired in all required files' };
        }
        return checkTestsAndTypecheck(repoDir, env);
      },
    },
    {
      id: 't6-config-and-git-inspect',
      prompt:
        'Inspect git status, the latest 2 git commits, and report the values of `DEFAULT_TIMEOUT_MS`, `MAX_BATCH_SIZE`, `RETRY_LIMIT`, and `CONFIG_SCHEMA_VERSION` from `src/config.ts` along with where `src/handlers/quotas.ts` uses them. Do not modify any files.',
      setup: (repoDir) => {
        const cfgPath = path.join(repoDir, 'src/config.ts');
        const cfgSrc = fs.readFileSync(cfgPath, 'utf8');
        fs.writeFileSync(cfgPath, cfgSrc.replace('MAX_BATCH_SIZE = 25;', 'MAX_BATCH_SIZE = 50;'), 'utf8');
        execFileSync(
          'git',
          [
            '-c',
            'user.name=Benchmark',
            '-c',
            'user.email=bench@example.invalid',
            'commit',
            '-am',
            'feat: bump max batch size to 50',
          ],
          { cwd: repoDir, stdio: 'ignore', windowsHide: true },
        );
        const readmePath = path.join(repoDir, 'README.md');
        fs.appendFileSync(readmePath, '\nStatus: active\n', 'utf8');
      },
      validate: (_repoDir, finalResultText) => {
        const lower = finalResultText.toLowerCase();
        const required = ['readme.md', 'bump max batch size', '5000', '50', '3', '2', 'quotas.ts'];
        const missing = required.filter((token) => !lower.includes(token));
        if (missing.length > 0) {
          return { passed: false, reason: `Missing expected inspection tokens: ${missing.join(', ')}` };
        }
        return { passed: true };
      },
    },
  ];
}

function emptyParsedHostOutput(isError: boolean): ParsedClaudeJson {
  return {
    resultText: '',
    isError,
    numTurns: 0,
    durationMs: 0,
    totalCostUsd: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    toolCallCounts: {},
  };
}

function collectClaudeToolUsesFromEvents(events: readonly Record<string, unknown>[]): Record<string, number> {
  const counts: Record<string, number> = {};
  const seenIds = new Set<string>();
  for (const event of events) {
    const message = asRecord(event.message);
    const role = typeof message.role === 'string' ? message.role : typeof event.role === 'string' ? event.role : '';
    if (event.type !== 'assistant' && role !== 'assistant') {
      continue;
    }
    const content = Array.isArray(message.content)
      ? message.content
      : Array.isArray(event.content)
        ? event.content
        : [];
    for (const block of content) {
      const rec = asRecord(block);
      if (rec.type !== 'tool_use' || typeof rec.name !== 'string' || !rec.name.trim()) {
        continue;
      }
      const id = typeof rec.id === 'string' ? rec.id : '';
      if (id) {
        if (seenIds.has(id)) continue;
        seenIds.add(id);
      }
      const name = rec.name.trim();
      counts[name] = (counts[name] ?? 0) + 1;
    }
  }
  return counts;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function parseClaudeJsonOutput(stdout: string): ParsedClaudeJson {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return emptyParsedHostOutput(true);
  }

  let events: Record<string, unknown>[] = [];
  let isEventStream = false;
  let singleTarget: Record<string, unknown> | undefined;

  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      isEventStream = true;
      events = parsed.filter(isPlainObject);
    } else if (isPlainObject(parsed)) {
      singleTarget = parsed;
      events = [parsed];
    } else {
      return emptyParsedHostOutput(true);
    }
  } catch {
    isEventStream = true;
    const lines = trimmed.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    for (const line of lines) {
      try {
        const parsedLine: unknown = JSON.parse(line);
        if (isPlainObject(parsedLine)) {
          events.push(parsedLine);
        }
      } catch {
        // Skip non-JSON diagnostic lines in verbose stream-json output
      }
    }
    if (events.length === 0) {
      return emptyParsedHostOutput(true);
    }
  }

  const resultEntry = isEventStream
    ? [...events].reverse().find((item) => item.type === 'result')
    : singleTarget;
  const hasUsableResult = Boolean(
    resultEntry
      && (resultEntry.type === 'result'
        || (!isEventStream && (typeof resultEntry.result === 'string' || asNumber(resultEntry.num_turns) > 0))),
  );
  const resolvedTarget = resultEntry ?? {};
  const usage = asRecord(resolvedTarget.usage);

  return {
    resultText: typeof resolvedTarget.result === 'string' ? resolvedTarget.result : '',
    isError: !hasUsableResult || Boolean(resolvedTarget.is_error),
    numTurns: asNumber(resolvedTarget.num_turns),
    durationMs: asNumber(resolvedTarget.duration_ms),
    totalCostUsd: asNumber(resolvedTarget.total_cost_usd),
    inputTokens: asNumber(usage.input_tokens),
    outputTokens: asNumber(usage.output_tokens),
    cacheReadInputTokens: asNumber(usage.cache_read_input_tokens),
    toolCallCounts: collectClaudeToolUsesFromEvents(events),
  };
}

export function parseCodexJsonlOutput(stdout: string): ParsedClaudeJson {
  const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
  if (lines.length === 0) {
    return emptyParsedHostOutput(true);
  }

  let resultText = '';
  let isError = false;
  let numTurns = 0;
  let durationMs = 0;
  let totalCostUsd = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadInputTokens = 0;
  const toolCallCounts: Record<string, number> = {};

  for (const line of lines) {
    let event: Record<string, unknown>;
    try {
      event = asRecord(JSON.parse(line));
    } catch {
      return emptyParsedHostOutput(true);
    }

    const eventType = typeof event.type === 'string' ? event.type : '';
    if (eventType === 'turn.failed' || eventType === 'error') {
      isError = true;
      continue;
    }

    if (eventType === 'item.completed') {
      const item = asRecord(event.item);
      if (item.type === 'agent_message' && typeof item.text === 'string' && item.text.trim().length > 0) {
        resultText = item.text;
      }
      if (item.type === 'mcp_tool_call' && typeof item.tool === 'string' && item.tool.trim().length > 0) {
        const toolName = item.tool.trim();
        toolCallCounts[toolName] = (toolCallCounts[toolName] ?? 0) + 1;
      } else if (item.type === 'command_execution') {
        toolCallCounts.command_execution = (toolCallCounts.command_execution ?? 0) + 1;
      }
      continue;
    }

    if (eventType === 'turn.completed') {
      numTurns += 1;
      const usage = asRecord(event.usage);
      inputTokens += asNumber(usage.input_tokens);
      outputTokens += asNumber(usage.output_tokens);
      cacheReadInputTokens += asNumber(usage.cached_input_tokens ?? usage.cache_read_input_tokens);
      durationMs += asNumber(event.duration_ms);
      totalCostUsd += asNumber(event.total_cost_usd);
    }
  }

  if (numTurns === 0 && !resultText) {
    isError = true;
  }

  return {
    resultText,
    isError,
    numTurns,
    durationMs,
    totalCostUsd,
    inputTokens,
    outputTokens,
    cacheReadInputTokens,
    toolCallCounts,
  };
}

export function parseHostJsonOutput(host: LiveBenchmarkHost, stdout: string): ParsedClaudeJson {
  return host === 'codex' ? parseCodexJsonlOutput(stdout) : parseClaudeJsonOutput(stdout);
}

function runHostPrompt(
  bin: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve) => {
    const child = spawn(bin, [...args], {
      cwd,
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;
    const finish = (exitCode: number): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        exitCode,
      });
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore if exited
      }
      finish(1);
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
    child.on('error', () => finish(1));
    child.on('close', (code) => finish(typeof code === 'number' ? code : 1));
  });
}

function resolveDefaultServerEntry(): string {
  const candidates = [
    path.resolve(import.meta.dirname, '..', 'dist', 'server.mjs'),
    path.resolve(process.cwd(), 'dist', 'server.mjs'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[0]!;
}

function buildToolEnv(): NodeJS.ProcessEnv {
  const localBin = path.resolve(process.cwd(), 'node_modules', '.bin');
  const existingPath = process.env.PATH ?? '';
  const mergedPath = fs.existsSync(localBin)
    ? `${localBin}${path.delimiter}${existingPath}`
    : existingPath;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: mergedPath,
  };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

export function prepareIsolatedCodexHome(options: {
  sourceCodexHome?: string;
  targetCodexHome: string;
  serverEntryPath?: string;
}): void {
  fs.mkdirSync(options.targetCodexHome, { recursive: true });
  const sourceDir = options.sourceCodexHome?.trim()
    ? options.sourceCodexHome.trim()
    : path.join(os.homedir(), '.codex');
  const sourceAuth = path.join(sourceDir, 'auth.json');
  if (fs.existsSync(sourceAuth)) {
    const destAuth = path.join(options.targetCodexHome, 'auth.json');
    fs.copyFileSync(sourceAuth, destAuth);
    try {
      fs.chmodSync(destAuth, 0o600);
    } catch {
      // Ignore chmod limitations on filesystems without POSIX mode bits
    }
  }
  if (options.serverEntryPath) {
    const toml = `[mcp_servers.turnless]\ncommand = "node"\nargs = [${JSON.stringify(options.serverEntryPath)}]\n`;
    fs.writeFileSync(path.join(options.targetCodexHome, 'config.toml'), toml, 'utf8');
  }
}

function aggregateArmRuns(runs: readonly ArmRunMetrics[]): ArmAggregateMetrics {
  const passed = runs.filter((r) => r.passed).length;
  const repeats = runs.length;
  return {
    passed,
    repeats,
    passRate: repeats > 0 ? roundFourDecimals(passed / repeats) : 0,
    turns: computeDispersion(runs.map((r) => r.numTurns), roundOneDecimal),
    durationMs: computeDispersion(runs.map((r) => r.durationMs), roundOneDecimal),
    totalCostUsd: computeDispersion(runs.map((r) => r.totalCostUsd), roundSixDecimals),
    inputTokens: computeDispersion(runs.map((r) => r.inputTokens), roundOneDecimal),
    outputTokens: computeDispersion(runs.map((r) => r.outputTokens), roundOneDecimal),
    cacheReadInputTokens: computeDispersion(runs.map((r) => r.cacheReadInputTokens), roundOneDecimal),
    toolCalls: summarizeToolCalls(mergeToolCallCounts(runs.map((r) => r.toolCalls.byTool))),
    runs: [...runs],
  };
}

export function buildLiveAbReport(options: {
  host: LiveBenchmarkHost;
  comparisonMode: LiveComparisonMode;
  claudeMode: boolean;
  repeats: number;
  armLabels: { baseline: string; candidate: string };
  taskRuns: readonly { taskId: BenchmarkTaskId; baselineRuns: readonly ArmRunMetrics[]; candidateRuns: readonly ArmRunMetrics[] }[];
}): LiveAbReport {
  const pairedResults: PairedTaskResult[] = options.taskRuns.map((entry) => {
    const baseline = aggregateArmRuns(entry.baselineRuns);
    const candidate = aggregateArmRuns(entry.candidateRuns);
    const turnsSavedMean = roundOneDecimal(baseline.turns.mean - candidate.turns.mean);
    const turnsSavedPct = baseline.turns.mean > 0 ? roundOneDecimal((turnsSavedMean / baseline.turns.mean) * 100) : 0;
    return {
      taskId: entry.taskId,
      baseline,
      candidate,
      delta: {
        turnsSavedMean,
        turnsSavedPct,
        durationSavedMsMean: roundOneDecimal(baseline.durationMs.mean - candidate.durationMs.mean),
        costSavedUsdMean: roundSixDecimals(baseline.totalCostUsd.mean - candidate.totalCostUsd.mean),
        cacheReadDeltaMean: roundOneDecimal(candidate.cacheReadInputTokens.mean - baseline.cacheReadInputTokens.mean),
        readOutlineRateDelta: roundFourDecimals(candidate.toolCalls.readOutlineRate - baseline.toolCalls.readOutlineRate),
      },
    };
  });

  const repeatTotals: RepeatTotals[] = Array.from({ length: options.repeats }, (_, repeatIndex) => {
    const baseSlice = options.taskRuns.map((t) => t.baselineRuns[repeatIndex]).filter((r): r is ArmRunMetrics => Boolean(r));
    const candSlice = options.taskRuns.map((t) => t.candidateRuns[repeatIndex]).filter((r): r is ArmRunMetrics => Boolean(r));
    return {
      repeatIndex,
      baselinePassed: baseSlice.filter((r) => r.passed).length,
      candidatePassed: candSlice.filter((r) => r.passed).length,
      baselineTurns: baseSlice.reduce((acc, r) => acc + r.numTurns, 0),
      candidateTurns: candSlice.reduce((acc, r) => acc + r.numTurns, 0),
      baselineDurationMs: baseSlice.reduce((acc, r) => acc + r.durationMs, 0),
      candidateDurationMs: candSlice.reduce((acc, r) => acc + r.durationMs, 0),
      baselineCostUsd: roundSixDecimals(baseSlice.reduce((acc, r) => acc + r.totalCostUsd, 0)),
      candidateCostUsd: roundSixDecimals(candSlice.reduce((acc, r) => acc + r.totalCostUsd, 0)),
      baselineCacheReadInputTokens: baseSlice.reduce((acc, r) => acc + r.cacheReadInputTokens, 0),
      candidateCacheReadInputTokens: candSlice.reduce((acc, r) => acc + r.cacheReadInputTokens, 0),
      baselineReadOutlineCalls: baseSlice.reduce((acc, r) => acc + r.toolCalls.readOutlineCalls, 0),
      candidateReadOutlineCalls: candSlice.reduce((acc, r) => acc + r.toolCalls.readOutlineCalls, 0),
      baselineTotalToolCalls: baseSlice.reduce((acc, r) => acc + r.toolCalls.totalToolCalls, 0),
      candidateTotalToolCalls: candSlice.reduce((acc, r) => acc + r.toolCalls.totalToolCalls, 0),
    };
  });

  const allBaselineRuns = options.taskRuns.flatMap((t) => t.baselineRuns);
  const allCandidateRuns = options.taskRuns.flatMap((t) => t.candidateRuns);
  const totalRunsPerArm = allBaselineRuns.length;
  const baselinePassed = allBaselineRuns.filter((r) => r.passed).length;
  const candidatePassed = allCandidateRuns.filter((r) => r.passed).length;

  const baselineTurns = computeDispersion(repeatTotals.map((r) => r.baselineTurns), roundOneDecimal);
  const candidateTurns = computeDispersion(repeatTotals.map((r) => r.candidateTurns), roundOneDecimal);
  const turnsSavedMean = roundOneDecimal(baselineTurns.mean - candidateTurns.mean);
  const baselineDurationMs = computeDispersion(repeatTotals.map((r) => r.baselineDurationMs), roundOneDecimal);
  const candidateDurationMs = computeDispersion(repeatTotals.map((r) => r.candidateDurationMs), roundOneDecimal);
  const baselineCostUsd = computeDispersion(repeatTotals.map((r) => r.baselineCostUsd), roundSixDecimals);
  const candidateCostUsd = computeDispersion(repeatTotals.map((r) => r.candidateCostUsd), roundSixDecimals);
  const costSavedUsdMean = roundSixDecimals(baselineCostUsd.mean - candidateCostUsd.mean);
  const totalSpendUsd = roundSixDecimals(
    repeatTotals.reduce((acc, r) => acc + r.baselineCostUsd + r.candidateCostUsd, 0),
  );
  const baselineCacheReadInputTokens = computeDispersion(
    repeatTotals.map((r) => r.baselineCacheReadInputTokens),
    roundOneDecimal,
  );
  const candidateCacheReadInputTokens = computeDispersion(
    repeatTotals.map((r) => r.candidateCacheReadInputTokens),
    roundOneDecimal,
  );
  const baselineToolCalls = summarizeToolCalls(mergeToolCallCounts(allBaselineRuns.map((r) => r.toolCalls.byTool)));
  const candidateToolCalls = summarizeToolCalls(mergeToolCallCounts(allCandidateRuns.map((r) => r.toolCalls.byTool)));

  return {
    schemaVersion: 2,
    generatedAt: new Date().toISOString(),
    host: options.host,
    comparisonMode: options.comparisonMode,
    claudeMode: options.claudeMode,
    repeats: options.repeats,
    tasksRun: pairedResults.length,
    armLabels: options.armLabels,
    summary: {
      totalRunsPerArm,
      baselinePassed,
      candidatePassed,
      baselinePassRate: totalRunsPerArm > 0 ? roundFourDecimals(baselinePassed / totalRunsPerArm) : 0,
      candidatePassRate: allCandidateRuns.length > 0 ? roundFourDecimals(candidatePassed / allCandidateRuns.length) : 0,
      baselineTurns,
      candidateTurns,
      turnsSavedMean,
      turnsSavedPct: baselineTurns.mean > 0 ? roundOneDecimal((turnsSavedMean / baselineTurns.mean) * 100) : 0,
      baselineDurationMs,
      candidateDurationMs,
      durationSavedMsMean: roundOneDecimal(baselineDurationMs.mean - candidateDurationMs.mean),
      baselineCostUsd,
      candidateCostUsd,
      totalSpendUsd,
      costSavedUsdMean,
      costSavedPct: baselineCostUsd.mean > 0 ? roundOneDecimal((costSavedUsdMean / baselineCostUsd.mean) * 100) : 0,
      baselineCacheReadInputTokens,
      candidateCacheReadInputTokens,
      cacheReadDeltaMean: roundOneDecimal(candidateCacheReadInputTokens.mean - baselineCacheReadInputTokens.mean),
      baselineToolCalls,
      candidateToolCalls,
      readOutlineRateDelta: roundFourDecimals(candidateToolCalls.readOutlineRate - baselineToolCalls.readOutlineRate),
      repeatTotals,
    },
    tasks: pairedResults,
  };
}

async function runSingleArm(options: {
  host: LiveBenchmarkHost;
  comparisonMode: LiveComparisonMode;
  arm: 'baseline' | 'candidate';
  repeatIndex: number;
  task: LiveTaskSpec;
  serverEntryPath?: string;
  claudeMode: boolean;
  includeRoutingInstructions?: boolean;
  timeoutMs: number;
  toolEnv: NodeJS.ProcessEnv;
}): Promise<ArmRunMetrics> {
  const tempRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), `turnless-ab-${options.task.id}-${options.arm}-r${options.repeatIndex}-`),
  );
  const repoDir = path.join(tempRoot, 'repo');
  const mcpConfigPath = path.join(tempRoot, `mcp-${options.arm}.json`);

  try {
    createFixtureRepo(repoDir, { initGit: true });
    options.task.setup(repoDir);

    const mcpPayload = buildMcpConfigPayload({
      host: options.host,
      serverEntryPath: options.serverEntryPath,
      claudeMode: options.claudeMode,
    });
    fs.writeFileSync(mcpConfigPath, JSON.stringify(mcpPayload), 'utf8');

    const armEnv = { ...options.toolEnv };
    if (options.host === 'codex') {
      const codexHome = path.join(tempRoot, 'codex-home');
      prepareIsolatedCodexHome({
        sourceCodexHome: options.toolEnv.CODEX_HOME,
        targetCodexHome: codexHome,
        serverEntryPath: options.serverEntryPath,
      });
      armEnv.CODEX_HOME = codexHome;
    }

    const systemPrompt = buildArmSystemPrompt({
      comparisonMode: options.comparisonMode,
      arm: options.arm,
      repoDir,
      includeRoutingInstructions: options.includeRoutingInstructions,
    });

    const cmdSpec = buildLiveArmCommand({
      host: options.host,
      prompt: options.task.prompt,
      mcpConfigPath,
      systemPrompt,
    });

    const startedAt = Date.now();
    const res = await runHostPrompt(cmdSpec.bin, cmdSpec.args, repoDir, armEnv, options.timeoutMs);
    const wallMs = Date.now() - startedAt;
    const parsed = parseHostJsonOutput(options.host, res.stdout);
    const validation =
      res.exitCode === 0 && !parsed.isError
        ? options.task.validate(repoDir, parsed.resultText, options.toolEnv)
        : { passed: false, reason: `${options.host} invocation failed` };

    return {
      repeatIndex: options.repeatIndex,
      passed: validation.passed,
      numTurns: parsed.numTurns,
      durationMs: parsed.durationMs > 0 ? parsed.durationMs : wallMs,
      totalCostUsd: roundSixDecimals(parsed.totalCostUsd),
      inputTokens: parsed.inputTokens,
      outputTokens: parsed.outputTokens,
      cacheReadInputTokens: parsed.cacheReadInputTokens,
      toolCalls: summarizeToolCalls(parsed.toolCallCounts),
    };
  } finally {
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // Windows may briefly retain a handle on temp repo; do not abort benchmark results
    }
  }
}

export async function runLiveAb(options: {
  host?: LiveBenchmarkHost;
  taskFilter?: readonly string[];
  serverEntryPath?: string;
  baselineServerEntryPath?: string;
  candidateServerEntryPath?: string;
  claudeMode?: boolean;
  includeRoutingInstructions?: boolean;
  repeats?: number;
  maxBudgetUsd?: number;
  timeoutMs?: number;
} = {}): Promise<LiveAbReport> {
  const host: LiveBenchmarkHost = options.host ?? 'claude';
  const claudeMode = options.claudeMode ?? host === 'claude';
  const comparisonMode: LiveComparisonMode = options.baselineServerEntryPath ? 'ab-servers' : 'control-vs-turnless';
  const candidateServerEntryPath = path.resolve(
    options.candidateServerEntryPath ?? options.serverEntryPath ?? resolveDefaultServerEntry(),
  );
  if (!fs.existsSync(candidateServerEntryPath)) {
    throw new Error('Built candidate server entrypoint missing; run npm run build before live-ab');
  }

  const baselineServerEntryPath = options.baselineServerEntryPath
    ? path.resolve(options.baselineServerEntryPath)
    : undefined;
  if (baselineServerEntryPath && !fs.existsSync(baselineServerEntryPath)) {
    throw new Error('Baseline server entrypoint missing');
  }

  const repeats = Math.max(1, Math.floor(options.repeats ?? DEFAULT_LIVE_AB_REPEATS));
  const timeoutMs = options.timeoutMs ?? 180_000;
  const toolEnv = buildToolEnv();
  const allTasks = buildLiveAbTasks();
  const filterSet = options.taskFilter && options.taskFilter.length > 0 ? new Set(options.taskFilter) : null;
  const tasks = filterSet ? allTasks.filter((t) => filterSet.has(t.id)) : allTasks;

  const armLabels = comparisonMode === 'ab-servers'
    ? (claudeMode ? { baseline: 'baseline-claude', candidate: 'candidate-claude' } : { baseline: 'baseline', candidate: 'candidate' })
    : { baseline: 'control', candidate: claudeMode ? 'turnless-claude' : 'turnless' };

  const taskRunsMap = new Map<BenchmarkTaskId, { baselineRuns: ArmRunMetrics[]; candidateRuns: ArmRunMetrics[] }>(
    tasks.map((task) => [task.id, { baselineRuns: [], candidateRuns: [] }]),
  );

  let spentUsd = 0;

  for (let repeatIndex = 0; repeatIndex < repeats; repeatIndex++) {
    if (options.maxBudgetUsd !== undefined && spentUsd >= options.maxBudgetUsd) {
      throw new Error(`Live A/B budget cap reached (${spentUsd.toFixed(2)} >= ${options.maxBudgetUsd.toFixed(2)} USD) before repeat ${repeatIndex + 1}`);
    }

    // Interleave arm order across repeats to balance cache/load drift
    const armOrder: readonly ('baseline' | 'candidate')[] = repeatIndex % 2 === 0
      ? ['baseline', 'candidate']
      : ['candidate', 'baseline'];

    for (const task of tasks) {
      const bucket = taskRunsMap.get(task.id)!;
      const results = new Map<'baseline' | 'candidate', ArmRunMetrics>();
      for (const arm of armOrder) {
        if (options.maxBudgetUsd !== undefined && spentUsd >= options.maxBudgetUsd) {
          throw new Error(`Live A/B budget cap reached (${spentUsd.toFixed(2)} >= ${options.maxBudgetUsd.toFixed(2)} USD) during ${task.id} repeat ${repeatIndex + 1}`);
        }
        const metrics = await runSingleArm({
          host,
          comparisonMode,
          arm,
          repeatIndex,
          task,
          serverEntryPath: arm === 'baseline' ? baselineServerEntryPath : candidateServerEntryPath,
          claudeMode,
          includeRoutingInstructions: options.includeRoutingInstructions,
          timeoutMs,
          toolEnv,
        });
        spentUsd += metrics.totalCostUsd;
        results.set(arm, metrics);
      }

      const baseMetrics = results.get('baseline')!;
      const candMetrics = results.get('candidate')!;
      bucket.baselineRuns.push(baseMetrics);
      bucket.candidateRuns.push(candMetrics);

      process.stderr.write(
        `[live-ab r${repeatIndex + 1}/${repeats}] ${task.id}: ` +
          `${armLabels.baseline}(pass=${baseMetrics.passed},turns=${baseMetrics.numTurns},cost=$${baseMetrics.totalCostUsd.toFixed(3)},ro=${baseMetrics.toolCalls.readOutlineCalls}/${baseMetrics.toolCalls.totalToolCalls}) ` +
          `${armLabels.candidate}(pass=${candMetrics.passed},turns=${candMetrics.numTurns},cost=$${candMetrics.totalCostUsd.toFixed(3)},ro=${candMetrics.toolCalls.readOutlineCalls}/${candMetrics.toolCalls.totalToolCalls}) ` +
          `[spent=$${spentUsd.toFixed(2)}]\n`,
      );
    }
  }

  return buildLiveAbReport({
    host,
    comparisonMode,
    claudeMode,
    repeats,
    armLabels,
    taskRuns: tasks.map((task) => ({
      taskId: task.id,
      ...taskRunsMap.get(task.id)!,
    })),
  });
}

function requireCliArgValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (!value || value.startsWith('--')) {
    throw new Error(`Missing value for ${flag}`);
  }
  return value;
}

const VALID_BENCHMARK_TASK_IDS: ReadonlySet<string> = new Set(BENCHMARK_TASK_IDS);

export interface LiveAbCliOptions {
  host: LiveBenchmarkHost;
  outPath?: string;
  tasks?: string[];
  timeoutMs?: number;
  serverEntryPath?: string;
  baselineServerEntryPath?: string;
  candidateServerEntryPath?: string;
  claudeMode?: boolean;
  includeRoutingInstructions?: boolean;
  repeats: number;
  maxBudgetUsd?: number;
  dryRun: boolean;
}

export function parseLiveAbCliArgs(argv: readonly string[]): LiveAbCliOptions {
  let host: LiveBenchmarkHost = 'claude';
  let outPath: string | undefined;
  let tasks: string[] | undefined;
  let timeoutMs: number | undefined;
  let serverEntryPath: string | undefined;
  let baselineServerEntryPath: string | undefined;
  let candidateServerEntryPath: string | undefined;
  let claudeMode: boolean | undefined;
  let includeRoutingInstructions: boolean | undefined;
  let repeats = DEFAULT_LIVE_AB_REPEATS;
  let maxBudgetUsd: number | undefined;
  let dryRun = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--host') {
      const rawHost = requireCliArgValue(argv, i, '--host');
      if (rawHost !== 'claude' && rawHost !== 'codex') {
        throw new Error(`Invalid --host (${rawHost}); expected claude | codex`);
      }
      host = rawHost;
      i += 1;
      continue;
    }
    if (arg === '--out') {
      outPath = requireCliArgValue(argv, i, '--out');
      i += 1;
      continue;
    }
    if (arg === '--tasks') {
      const rawTasks = requireCliArgValue(argv, i, '--tasks');
      const parsedTasks = rawTasks.split(',').map((s) => s.trim()).filter(Boolean);
      if (parsedTasks.length === 0) {
        throw new Error('Invalid --tasks; expected at least one benchmark task id');
      }
      const unknownTasks = parsedTasks.filter((id) => !VALID_BENCHMARK_TASK_IDS.has(id));
      if (unknownTasks.length > 0) {
        throw new Error(
          `Unknown --tasks (${unknownTasks.join(', ')}); valid ids: ${BENCHMARK_TASK_IDS.join(', ')}`,
        );
      }
      tasks = parsedTasks;
      i += 1;
      continue;
    }
    if (arg === '--timeout-ms') {
      const rawTimeout = requireCliArgValue(argv, i, '--timeout-ms');
      const parsed = Number(rawTimeout);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new Error(`Invalid --timeout-ms (${rawTimeout}); expected positive number`);
      }
      timeoutMs = Math.floor(parsed);
      i += 1;
      continue;
    }
    if (arg === '--server') {
      serverEntryPath = requireCliArgValue(argv, i, '--server');
      i += 1;
      continue;
    }
    if (arg === '--baseline-server') {
      baselineServerEntryPath = requireCliArgValue(argv, i, '--baseline-server');
      i += 1;
      continue;
    }
    if (arg === '--candidate-server') {
      candidateServerEntryPath = requireCliArgValue(argv, i, '--candidate-server');
      i += 1;
      continue;
    }
    if (arg === '--repeats') {
      const rawRepeats = requireCliArgValue(argv, i, '--repeats');
      const parsed = Number(rawRepeats);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error(`Invalid --repeats (${rawRepeats}); expected positive integer`);
      }
      repeats = parsed;
      i += 1;
      continue;
    }
    if (arg === '--max-budget-usd') {
      const rawBudget = requireCliArgValue(argv, i, '--max-budget-usd');
      const parsed = Number(rawBudget);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new Error(`Invalid --max-budget-usd (${rawBudget}); expected positive number`);
      }
      maxBudgetUsd = parsed;
      i += 1;
      continue;
    }
    if (arg === '--claude') {
      claudeMode = true;
      continue;
    }
    if (arg === '--no-claude') {
      claudeMode = false;
      continue;
    }
    if (arg === '--include-routing-prompt') {
      includeRoutingInstructions = true;
      continue;
    }
    if (arg === '--no-routing-prompt') {
      includeRoutingInstructions = false;
      continue;
    }
    if (arg === '--dry-run') {
      dryRun = true;
      continue;
    }
    throw new Error(`Unknown live-ab argument: ${arg}`);
  }

  return {
    host,
    outPath,
    tasks,
    timeoutMs,
    serverEntryPath,
    baselineServerEntryPath,
    candidateServerEntryPath,
    claudeMode,
    includeRoutingInstructions,
    repeats,
    maxBudgetUsd,
    dryRun,
  };
}

export async function runLiveAbCli(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const opts = parseLiveAbCliArgs(argv);
  const comparisonMode: LiveComparisonMode = opts.baselineServerEntryPath ? 'ab-servers' : 'control-vs-turnless';
  const effectiveClaudeMode = opts.claudeMode ?? opts.host === 'claude';

  if (opts.dryRun) {
    const dryPayload = {
      schemaVersion: 2,
      mode: 'dry-run',
      host: opts.host,
      comparisonMode,
      claudeMode: effectiveClaudeMode,
      repeats: opts.repeats,
      taskIds: opts.tasks && opts.tasks.length > 0 ? opts.tasks : [...BENCHMARK_TASK_IDS],
    };
    const text = `${JSON.stringify(dryPayload, null, 2)}\n`;
    assertSanitizedReport(text);
    process.stdout.write(text);
    return;
  }

  const report = await runLiveAb({
    host: opts.host,
    taskFilter: opts.tasks,
    serverEntryPath: opts.serverEntryPath,
    baselineServerEntryPath: opts.baselineServerEntryPath,
    candidateServerEntryPath: opts.candidateServerEntryPath,
    claudeMode: effectiveClaudeMode,
    includeRoutingInstructions: opts.includeRoutingInstructions,
    repeats: opts.repeats,
    maxBudgetUsd: opts.maxBudgetUsd,
    timeoutMs: opts.timeoutMs,
  });

  const jsonText = `${JSON.stringify(report, null, 2)}\n`;
  assertSanitizedReport(jsonText);

  if (opts.outPath) {
    const resolvedOut = path.resolve(opts.outPath);
    fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
    fs.writeFileSync(resolvedOut, jsonText, 'utf8');
    const s = report.summary;
    process.stdout.write(
      `Live A/B complete (${report.comparisonMode}, repeats=${report.repeats}, claudeMode=${report.claudeMode}): ` +
        `tasks=${report.tasksRun}, basePass=${s.baselinePassed}/${s.totalRunsPerArm}, ` +
        `candPass=${s.candidatePassed}/${s.totalRunsPerArm}, turnsSavedMean=${s.turnsSavedMean} (${s.turnsSavedPct}%), ` +
        `costSavedMean=$${s.costSavedUsdMean}, readOutlineRate=${s.baselineToolCalls.readOutlineRate}->${s.candidateToolCalls.readOutlineRate}\n`,
    );
    return;
  }

  process.stdout.write(jsonText);
}

function isMainEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  const base = path.basename(entry).toLowerCase();
  if (!base.startsWith('live-ab')) return false;
  const left = import.meta.url;
  const right = pathToFileURL(path.resolve(entry)).href;
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

if (isMainEntry()) {
  runLiveAbCli().catch((err: unknown) => {
    process.stderr.write(`Live A/B error: ${(err as Error).message}\n`);
    process.exit(1);
  });
}
