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

export interface ArmRunMetrics {
  passed: boolean;
  numTurns: number;
  durationMs: number;
  totalCostUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
}

export interface PairedTaskResult {
  taskId: BenchmarkTaskId;
  control: ArmRunMetrics;
  turnless: ArmRunMetrics;
  delta: {
    turnsSaved: number;
    turnsSavedPct: number;
    durationSavedMs: number;
    costSavedUsd: number;
  };
}

export interface LiveAbReport {
  schemaVersion: number;
  generatedAt: string;
  tasksRun: number;
  summary: {
    controlPassed: number;
    turnlessPassed: number;
    totalControlTurns: number;
    totalTurnlessTurns: number;
    turnsSaved: number;
    turnsSavedPct: number;
    totalControlDurationMs: number;
    totalTurnlessDurationMs: number;
    durationSavedMs: number;
    totalControlCostUsd: number;
    totalTurnlessCostUsd: number;
    costSavedUsd: number;
    costSavedPct: number;
    totalControlTokens: {
      inputTokens: number;
      outputTokens: number;
      cacheReadInputTokens: number;
    };
    totalTurnlessTokens: {
      inputTokens: number;
      outputTokens: number;
      cacheReadInputTokens: number;
    };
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
    'json',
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

function roundSixDecimals(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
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

export function parseClaudeJsonOutput(stdout: string): ParsedClaudeJson {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return {
      resultText: '',
      isError: true,
      numTurns: 0,
      durationMs: 0,
      totalCostUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadInputTokens: 0,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    const lines = trimmed.split(/\r?\n/).filter(Boolean);
    const lastLine = lines[lines.length - 1] ?? '{}';
    try {
      parsed = JSON.parse(lastLine);
    } catch {
      return {
        resultText: '',
        isError: true,
        numTurns: 0,
        durationMs: 0,
        totalCostUsd: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadInputTokens: 0,
      };
    }
  }

  let target = asRecord(parsed);
  if (Array.isArray(parsed)) {
    const resultEntry = [...parsed].reverse().find((item) => asRecord(item).type === 'result');
    target = asRecord(resultEntry ?? parsed[parsed.length - 1]);
  }

  const usage = asRecord(target.usage);
  return {
    resultText: typeof target.result === 'string' ? target.result : '',
    isError: Boolean(target.is_error),
    numTurns: asNumber(target.num_turns),
    durationMs: asNumber(target.duration_ms),
    totalCostUsd: asNumber(target.total_cost_usd),
    inputTokens: asNumber(usage.input_tokens),
    outputTokens: asNumber(usage.output_tokens),
    cacheReadInputTokens: asNumber(usage.cache_read_input_tokens),
  };
}

export function parseCodexJsonlOutput(stdout: string): ParsedClaudeJson {
  const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
  if (lines.length === 0) {
    return {
      resultText: '',
      isError: true,
      numTurns: 0,
      durationMs: 0,
      totalCostUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadInputTokens: 0,
    };
  }

  let resultText = '';
  let isError = false;
  let numTurns = 0;
  let durationMs = 0;
  let totalCostUsd = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadInputTokens = 0;

  for (const line of lines) {
    let event: Record<string, unknown>;
    try {
      event = asRecord(JSON.parse(line));
    } catch {
      return {
        resultText: '',
        isError: true,
        numTurns: 0,
        durationMs: 0,
        totalCostUsd: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadInputTokens: 0,
      };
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

async function runSingleArm(options: {
  host: LiveBenchmarkHost;
  arm: 'control' | 'turnless';
  task: LiveTaskSpec;
  serverEntryPath: string;
  timeoutMs: number;
  toolEnv: NodeJS.ProcessEnv;
}): Promise<ArmRunMetrics> {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), `turnless-ab-${options.task.id}-${options.arm}-`));
  const repoDir = path.join(tempRoot, 'repo');
  const mcpConfigPath = path.join(tempRoot, `mcp-${options.arm}.json`);

  try {
    createFixtureRepo(repoDir, { initGit: true });
    options.task.setup(repoDir);

    const mcpPayload =
      options.arm === 'turnless'
        ? {
            mcpServers: {
              turnless: {
                command: 'node',
                args: [options.serverEntryPath],
              },
            },
          }
        : { mcpServers: {} };

    fs.writeFileSync(mcpConfigPath, JSON.stringify(mcpPayload), 'utf8');

    const armEnv = { ...options.toolEnv };
    if (options.host === 'codex') {
      const codexHome = path.join(tempRoot, 'codex-home');
      prepareIsolatedCodexHome({
        sourceCodexHome: options.toolEnv.CODEX_HOME,
        targetCodexHome: codexHome,
        serverEntryPath: options.arm === 'turnless' ? options.serverEntryPath : undefined,
      });
      armEnv.CODEX_HOME = codexHome;
    }

    const systemPrompt = options.arm === 'turnless'
      ? `${TURN_ROUTING_INSTRUCTIONS}\n\n${buildWorkspaceSnapshot(repoDir)}`
      : undefined;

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
      passed: validation.passed,
      numTurns: parsed.numTurns,
      durationMs: parsed.durationMs > 0 ? parsed.durationMs : wallMs,
      totalCostUsd: roundSixDecimals(parsed.totalCostUsd),
      inputTokens: parsed.inputTokens,
      outputTokens: parsed.outputTokens,
      cacheReadInputTokens: parsed.cacheReadInputTokens,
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
  timeoutMs?: number;
} = {}): Promise<LiveAbReport> {
  const host: LiveBenchmarkHost = options.host ?? 'claude';
  const serverEntryPath = path.resolve(options.serverEntryPath ?? resolveDefaultServerEntry());
  if (!fs.existsSync(serverEntryPath)) {
    throw new Error('Built server entrypoint missing; run npm run build before live-ab');
  }

  const timeoutMs = options.timeoutMs ?? 180_000;
  const toolEnv = buildToolEnv();
  const allTasks = buildLiveAbTasks();
  const filterSet = options.taskFilter && options.taskFilter.length > 0 ? new Set(options.taskFilter) : null;
  const tasks = filterSet ? allTasks.filter((t) => filterSet.has(t.id)) : allTasks;

  const pairedResults: PairedTaskResult[] = [];
  for (const task of tasks) {
    const control = await runSingleArm({
      host,
      arm: 'control',
      task,
      serverEntryPath,
      timeoutMs,
      toolEnv,
    });
    const turnless = await runSingleArm({
      host,
      arm: 'turnless',
      task,
      serverEntryPath,
      timeoutMs,
      toolEnv,
    });

    const turnsSaved = control.numTurns - turnless.numTurns;
    const turnsSavedPct = control.numTurns > 0 ? roundOneDecimal((turnsSaved / control.numTurns) * 100) : 0;

    process.stderr.write(
      `[live-ab] ${task.id}: control(pass=${control.passed},turns=${control.numTurns},ms=${control.durationMs}) ` +
        `turnless(pass=${turnless.passed},turns=${turnless.numTurns},ms=${turnless.durationMs})\n`,
    );

    pairedResults.push({
      taskId: task.id,
      control,
      turnless,
      delta: {
        turnsSaved,
        turnsSavedPct,
        durationSavedMs: control.durationMs - turnless.durationMs,
        costSavedUsd: roundSixDecimals(control.totalCostUsd - turnless.totalCostUsd),
      },
    });
  }

  const totalControlTurns = pairedResults.reduce((acc, item) => acc + item.control.numTurns, 0);
  const totalTurnlessTurns = pairedResults.reduce((acc, item) => acc + item.turnless.numTurns, 0);
  const turnsSaved = totalControlTurns - totalTurnlessTurns;
  const totalControlDurationMs = pairedResults.reduce((acc, item) => acc + item.control.durationMs, 0);
  const totalTurnlessDurationMs = pairedResults.reduce((acc, item) => acc + item.turnless.durationMs, 0);
  const totalControlCostUsd = roundSixDecimals(
    pairedResults.reduce((acc, item) => acc + item.control.totalCostUsd, 0),
  );
  const totalTurnlessCostUsd = roundSixDecimals(
    pairedResults.reduce((acc, item) => acc + item.turnless.totalCostUsd, 0),
  );
  const costSavedUsd = roundSixDecimals(totalControlCostUsd - totalTurnlessCostUsd);

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    tasksRun: pairedResults.length,
    summary: {
      controlPassed: pairedResults.filter((item) => item.control.passed).length,
      turnlessPassed: pairedResults.filter((item) => item.turnless.passed).length,
      totalControlTurns,
      totalTurnlessTurns,
      turnsSaved,
      turnsSavedPct: totalControlTurns > 0 ? roundOneDecimal((turnsSaved / totalControlTurns) * 100) : 0,
      totalControlDurationMs,
      totalTurnlessDurationMs,
      durationSavedMs: totalControlDurationMs - totalTurnlessDurationMs,
      totalControlCostUsd,
      totalTurnlessCostUsd,
      costSavedUsd,
      costSavedPct: totalControlCostUsd > 0 ? roundOneDecimal((costSavedUsd / totalControlCostUsd) * 100) : 0,
      totalControlTokens: {
        inputTokens: pairedResults.reduce((acc, item) => acc + item.control.inputTokens, 0),
        outputTokens: pairedResults.reduce((acc, item) => acc + item.control.outputTokens, 0),
        cacheReadInputTokens: pairedResults.reduce((acc, item) => acc + item.control.cacheReadInputTokens, 0),
      },
      totalTurnlessTokens: {
        inputTokens: pairedResults.reduce((acc, item) => acc + item.turnless.inputTokens, 0),
        outputTokens: pairedResults.reduce((acc, item) => acc + item.turnless.outputTokens, 0),
        cacheReadInputTokens: pairedResults.reduce((acc, item) => acc + item.turnless.cacheReadInputTokens, 0),
      },
    },
    tasks: pairedResults,
  };
}

function parseCliArgs(argv: readonly string[]): {
  host: LiveBenchmarkHost;
  outPath?: string;
  tasks?: string[];
  timeoutMs?: number;
  serverEntryPath?: string;
  dryRun: boolean;
} {
  let host: LiveBenchmarkHost = 'claude';
  let outPath: string | undefined;
  let tasks: string[] | undefined;
  let timeoutMs: number | undefined;
  let serverEntryPath: string | undefined;
  let dryRun = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--host' && argv[i + 1]) {
      const rawHost = argv[i + 1]!;
      if (rawHost !== 'claude' && rawHost !== 'codex') {
        throw new Error(`Invalid --host (${rawHost}); expected claude | codex`);
      }
      host = rawHost;
      i += 1;
      continue;
    }
    if (arg === '--out' && argv[i + 1]) {
      outPath = argv[i + 1]!;
      i += 1;
      continue;
    }
    if (arg === '--tasks' && argv[i + 1]) {
      tasks = argv[i + 1]!.split(',').map((s) => s.trim()).filter(Boolean);
      i += 1;
      continue;
    }
    if (arg === '--timeout-ms' && argv[i + 1]) {
      const parsed = Number(argv[i + 1]);
      if (Number.isFinite(parsed) && parsed > 0) {
        timeoutMs = Math.floor(parsed);
      }
      i += 1;
      continue;
    }
    if (arg === '--server' && argv[i + 1]) {
      serverEntryPath = argv[i + 1]!;
      i += 1;
      continue;
    }
    if (arg === '--dry-run') {
      dryRun = true;
    }
  }

  return { host, outPath, tasks, timeoutMs, serverEntryPath, dryRun };
}

export async function runLiveAbCli(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const opts = parseCliArgs(argv);
  if (opts.dryRun) {
    const dryPayload = {
      schemaVersion: 1,
      mode: 'dry-run',
      host: opts.host,
      taskIds: [...BENCHMARK_TASK_IDS],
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
      `Live A/B complete: tasks=${report.tasksRun}, controlPass=${s.controlPassed}, ` +
        `turnlessPass=${s.turnlessPassed}, turnsSaved=${s.turnsSaved} (${s.turnsSavedPct}%), ` +
        `costSavedUsd=${s.costSavedUsd}\n`,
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
