import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const OVERSIZED_OUTPUT_CHARS = 8000;
const SAVED_CALL_OVERHEAD_TOKENS = 30;
const SAVED_TURN_OVERHEAD_TOKENS = 1500;
const CHARS_PER_TOKEN = 4;

export type ToolCategory = 'search' | 'read' | 'edit' | 'check' | 'other';

export interface ParsedToolCall {
  index: number;
  turnIndex: number;
  kind: ToolCategory;
  orientationCandidate: boolean;
  strongOrientation: boolean;
}

export interface BurstBreakdown {
  searchBursts: number;
  readBursts: number;
  editVerifyBursts: number;
  checkBursts: number;
  coldStartBursts: number;
}

export type OfflineHost = 'claude' | 'omp' | 'codex' | 'antigravity';

export interface SessionAnalysis {
  host: OfflineHost;
  totalToolCalls: number;
  batchableCalls: number;
  projectedTurnlessCalls: number;
  callsSaved: number;
  callsSavedPct: number;
  estimatedTurnsSaved: number;
  estimatedTokensSaved: number;
  oversizedToolOutputs: number;
  burstBreakdown: BurstBreakdown;
  /** Distinct assistant turns that issued at least one tool call. */
  toolTurns: number;
  /** Real turnless MCP calls found in the transcript, keyed by tool name. */
  turnlessToolCounts: Record<string, number>;
}

/** Per-session averages for one cohort of sessions. */
export interface CohortSummary {
  sessions: number;
  avgToolCallsPerSession: number;
  avgToolTurnsPerSession: number;
  avgToolCallsPerTurn: number;
  /** Native calls that could still have been batched (the projection's callsSaved). */
  avgMissedBatchableCallsPerSession: number;
  missedBatchablePct: number;
  avgOversizedOutputsPerSession: number;
}

/**
 * Observed turnless adoption. The cohort comparison is correlational: sessions that
 * used turnless differ in date, project, and task size from those that did not.
 */
export interface TurnlessUsageSummary {
  sessionsUsingTurnless: number;
  turnlessCalls: number;
  toolCounts: Record<string, number>;
  withTurnless: CohortSummary;
  withoutTurnless: CohortSummary;
}

export interface HostAnalysisSummary {
  sessionsAnalyzed: number;
  totalToolCalls: number;
  batchableCalls: number;
  projectedTurnlessCalls: number;
  callsSaved: number;
  callsSavedPct: number;
  estimatedTurnsSaved: number;
  estimatedTokensSaved: number;
  oversizedToolOutputs: number;
  burstBreakdown: BurstBreakdown;
  turnlessUsage: TurnlessUsageSummary;
}

export interface OfflineBenchmarkReport {
  schemaVersion: number;
  generatedAt: string;
  methodology: {
    estimatedOnly: true;
    charsPerToken: number;
    savedCallOverheadTokens: number;
    savedTurnOverheadTokens: number;
    oversizedOutputCapChars: number;
    note: string;
  };
  hosts: {
    claude: HostAnalysisSummary;
    omp: HostAnalysisSummary;
    codex: HostAnalysisSummary;
    antigravity: HostAnalysisSummary;
  };
  combined: HostAnalysisSummary;
}

interface RawToolInvocation {
  turnIndex: number;
  name: string;
  input: Record<string, unknown>;
}

const MANIFEST_FILES = new Set([
  'package.json',
  'tsconfig.json',
  'pyproject.toml',
  'cargo.toml',
  'go.mod',
  'composer.json',
  'makefile',
  'readme.md',
]);

const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  'status',
  'log',
  'diff',
  'show',
  'rev-parse',
  'ls-files',
  'describe',
  'blame',
]);

const VERIFICATION_CMD_PATTERNS: RegExp[] = [
  /^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|typecheck|lint|check|verify|build)\b/i,
  /^(?:npx|pnpx|bunx)?\s*tsc\b/i,
  /^(?:npx\s+)?(?:eslint|prettier\s+--check|biome\s+check|vitest|jest|mocha|ava)\b/i,
  /^node\s+--test\b/i,
  /^(?:pytest|mypy|ruff\s+check|go\s+(?:test|vet)|cargo\s+(?:test|check|clippy)|phpunit|composer\s+test)\b/i,
];

const SHELL_TOOL_NAMES = new Set([
  'bash',
  'powershell',
  'exec',
  'exec_command',
  'shell',
  'shell_command',
  'run_command',
]);

const LEADING_DIR_CHANGE_PREFIX =
  /^(?:Set-Location|cd|sl|Push-Location|pushd)\s+(?:(?:-LiteralPath|-Path|\/d)\s+)?(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s*(?:&&|;)\s*/i;

const ORIENTATION_BASH_PATTERNS: RegExp[] = [
  /^(?:ls|dir|tree|pwd|Get-ChildItem|gci|Get-Location)\b/i,
  /^find\s+\S+(?:\s+-maxdepth\s+[123])?/i,
  /^git\s+(?:-C\s+(?:"[^"]*"|'[^']*'|\S+)\s+)?(?:status|log|branch|rev-parse)\b/i,
];

function roundOneDecimal(value: number): number {
  return Math.round(value * 10) / 10;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function extractStringArg(input: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const value = input[key];
    if (typeof value === 'string') {
      return value;
    }
  }
  return '';
}

function splitShellSegments(command: string): string[] {
  return command
    .split(/(?:&&|\|\||;)/)
    .map((part) => part.trim())
    .filter(Boolean);
}

function hasUnsafeRedirection(command: string): boolean {
  const withoutStderrRedirect = command.replace(/\d*>&\d+/g, '');
  return /[<>]/.test(withoutStderrRedirect);
}

function stripLeadingDirectoryChange(command: string): string {
  let current = command.trim();
  while (LEADING_DIR_CHANGE_PREFIX.test(current)) {
    current = current.replace(LEADING_DIR_CHANGE_PREFIX, '').trim();
  }
  return current;
}

function extractSafeShellSegments(command: string): string[] {
  const trimmed = command.trim();
  if (!trimmed || hasUnsafeRedirection(trimmed)) {
    return [];
  }
  const normalized = stripLeadingDirectoryChange(trimmed);
  if (!normalized) {
    return [];
  }
  return splitShellSegments(normalized);
}

function isReadOnlyGitCommand(command: string): boolean {
  const segments = extractSafeShellSegments(command);
  if (segments.length === 0) {
    return false;
  }
  return segments.every((seg) => {
    const match = /^git\s+(?:-C\s+(?:"[^"]*"|'[^']*'|\S+)\s+)?([a-z-]+)(?:\s+(.*))?$/i.exec(seg);
    if (!match) return false;
    const sub = (match[1] ?? '').toLowerCase();
    const rest = match[2] ?? '';
    if (READ_ONLY_GIT_SUBCOMMANDS.has(sub)) {
      return true;
    }
    if (sub === 'branch' || sub === 'tag') {
      return !/\s(?:-[dDmMf]|--delete|--force|--move)\b/.test(` ${rest}`);
    }
    return false;
  });
}

function isVerificationCommand(command: string): boolean {
  const segments = extractSafeShellSegments(command);
  if (segments.length === 0) {
    return false;
  }
  return segments.every((seg) => VERIFICATION_CMD_PATTERNS.some((pattern) => pattern.test(seg)));
}

function isOrientationBashCommand(command: string): boolean {
  const segments = extractSafeShellSegments(command);
  if (segments.length === 0) {
    return false;
  }
  return segments.every((seg) => ORIENTATION_BASH_PATTERNS.some((pattern) => pattern.test(seg)));
}

function isManifestPath(filePath: string): boolean {
  if (!filePath) return false;
  const base = path.posix.basename(filePath.replace(/\\/g, '/')).toLowerCase();
  return MANIFEST_FILES.has(base);
}

function isBroadGlobPattern(pattern: string): boolean {
  const clean = pattern.trim();
  return clean === '*' || clean === '**/*' || clean === '**' || /^[^/\\]+\/\*$/.test(clean);
}

function classifyToolInvocation(raw: RawToolInvocation, index: number): ParsedToolCall {
  const normalized = raw.name.trim().toLowerCase();

  if (normalized === 'grep' || normalized === 'grep_search' || normalized === 'find_by_name' || normalized === 'list_dir') {
    return {
      index,
      turnIndex: raw.turnIndex,
      kind: 'search',
      orientationCandidate: normalized === 'list_dir',
      strongOrientation: normalized === 'list_dir',
    };
  }

  if (normalized === 'glob') {
    const pattern = extractStringArg(raw.input, ['pattern', 'glob']);
    return {
      index,
      turnIndex: raw.turnIndex,
      kind: 'search',
      orientationCandidate: isBroadGlobPattern(pattern),
      strongOrientation: false,
    };
  }

  if (normalized === 'read' || normalized === 'read_file' || normalized === 'view_file') {
    const filePath = extractStringArg(raw.input, ['file_path', 'path', 'Path', 'AbsolutePath']);
    const manifest = isManifestPath(filePath);
    return {
      index,
      turnIndex: raw.turnIndex,
      kind: 'read',
      orientationCandidate: manifest,
      strongOrientation: manifest,
    };
  }

  if (
    normalized === 'edit'
    || normalized === 'multiedit'
    || normalized === 'write'
    || normalized === 'edit_file'
    || normalized === 'write_file'
    || normalized === 'replace_file_content'
    || normalized === 'multi_replace_file_content'
    || normalized === 'apply_patch'
  ) {
    return {
      index,
      turnIndex: raw.turnIndex,
      kind: 'edit',
      orientationCandidate: false,
      strongOrientation: false,
    };
  }

  if (SHELL_TOOL_NAMES.has(normalized)) {
    const cmd = extractStringArg(raw.input, ['command', 'cmd', 'CommandLine']);
    const orientationBash = isOrientationBashCommand(cmd);
    if (isVerificationCommand(cmd)) {
      return {
        index,
        turnIndex: raw.turnIndex,
        kind: 'check',
        orientationCandidate: false,
        strongOrientation: false,
      };
    }
    if (isReadOnlyGitCommand(cmd)) {
      return {
        index,
        turnIndex: raw.turnIndex,
        kind: 'search',
        orientationCandidate: orientationBash,
        strongOrientation: orientationBash,
      };
    }
    return {
      index,
      turnIndex: raw.turnIndex,
      kind: 'other',
      orientationCandidate: orientationBash,
      strongOrientation: orientationBash,
    };
  }

  return {
    index,
    turnIndex: raw.turnIndex,
    kind: 'other',
    orientationCandidate: false,
    strongOrientation: false,
  };
}

function measureContentCharLength(content: unknown): number {
  if (typeof content === 'string') {
    return content.length;
  }
  if (Array.isArray(content)) {
    let total = 0;
    for (const part of content) {
      if (typeof part === 'string') {
        total += part.length;
        continue;
      }
      const record = asRecord(part);
      if (typeof record.text === 'string') {
        total += record.text.length;
      } else {
        total += JSON.stringify(part ?? '').length;
      }
    }
    return total;
  }
  if (content === null || content === undefined) {
    return 0;
  }
  return JSON.stringify(content).length;
}

function countDistinctTurns(calls: readonly ParsedToolCall[]): number {
  const turns = new Set<number>();
  for (const call of calls) {
    turns.add(call.turnIndex);
  }
  return turns.size;
}

// Claude/Codex: mcp__turnless__batch_search; Antigravity: mcp_turnless_turnless_batch_search.
const TURNLESS_TOOL_NAME = /(?:^|[_.:-])turnless[_.:-]+(?:turnless[_.:-]+)?([a-z][a-z_]*)$/i;

export function turnlessToolName(rawName: string): string | null {
  const match = TURNLESS_TOOL_NAME.exec(rawName.trim());
  return match?.[1] ? match[1].toLowerCase() : null;
}

// OMP mounts MCP tools as shell commands, so a call arrives as `bash` running `mcp__turnless_batch_search -j '{...}'`.
// `--help` probes are discovery overhead, not usage.
function turnlessToolOfInvocation(inv: RawToolInvocation): string | null {
  const direct = turnlessToolName(inv.name);
  if (direct) return direct;
  if (!SHELL_TOOL_NAMES.has(inv.name.trim().toLowerCase())) return null;
  const command = stripLeadingDirectoryChange(extractStringArg(inv.input, ['command', 'cmd', 'CommandLine']));
  const [toolCommand = ''] = splitShellSegments(command);
  const [firstToken = '', ...args] = toolCommand.split(/\s+/);
  const isHelpProbe = args.length === 1 && (args[0] === '--help' || args[0] === '-h');
  return isHelpProbe ? null : turnlessToolName(firstToken);
}

function countTurnlessTools(invocations: readonly RawToolInvocation[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const inv of invocations) {
    const tool = turnlessToolOfInvocation(inv);
    if (tool) counts[tool] = (counts[tool] ?? 0) + 1;
  }
  return counts;
}

function analyzeSession(
  host: OfflineHost,
  invocations: readonly RawToolInvocation[],
  oversizedOutputs: number,
  oversizedExcessChars: number,
): SessionAnalysis {
  const parsedCalls = invocations.map((inv, index) => classifyToolInvocation(inv, index));
  return {
    ...analyzeParsedCalls(host, parsedCalls, oversizedOutputs, oversizedExcessChars),
    toolTurns: countDistinctTurns(parsedCalls),
    turnlessToolCounts: countTurnlessTools(invocations),
  };
}

function analyzeParsedCalls(
  host: OfflineHost,
  calls: readonly ParsedToolCall[],
  oversizedOutputs: number,
  oversizedExcessChars: number,
): Omit<SessionAnalysis, 'toolTurns' | 'turnlessToolCounts'> {
  const totalToolCalls = calls.length;
  if (totalToolCalls === 0) {
    return {
      host,
      totalToolCalls: 0,
      batchableCalls: 0,
      projectedTurnlessCalls: 0,
      callsSaved: 0,
      callsSavedPct: 0,
      estimatedTurnsSaved: 0,
      estimatedTokensSaved: Math.floor(oversizedExcessChars / CHARS_PER_TOKEN),
      oversizedToolOutputs: oversizedOutputs,
      burstBreakdown: {
        searchBursts: 0,
        readBursts: 0,
        editVerifyBursts: 0,
        checkBursts: 0,
        coldStartBursts: 0,
      },
    };
  }

  const consumed = new Array<boolean>(totalToolCalls).fill(false);
  const breakdown: BurstBreakdown = {
    searchBursts: 0,
    readBursts: 0,
    editVerifyBursts: 0,
    checkBursts: 0,
    coldStartBursts: 0,
  };

  let batchableCalls = 0;
  let projectedForBursts = 0;
  let estimatedTurnsSaved = 0;

  // 1. Cold-start orientation burst within the first 3 turns (turnIndex 0..2).
  const earlyOrientation = calls.filter((c) => c.turnIndex <= 2 && c.orientationCandidate);
  const strongOrientationCount = earlyOrientation.filter((c) => c.strongOrientation).length;
  if (earlyOrientation.length >= 2 && strongOrientationCount >= 1) {
    for (const c of earlyOrientation) {
      consumed[c.index] = true;
    }
    breakdown.coldStartBursts = 1;
    batchableCalls += earlyOrientation.length;

    const orientationTurns = new Set(earlyOrientation.map((c) => c.turnIndex));
    for (const turn of orientationTurns) {
      const hasRemainingInTurn = calls.some((c) => c.turnIndex === turn && !consumed[c.index]);
      if (!hasRemainingInTurn) {
        estimatedTurnsSaved += 1;
      }
    }
  }

  // 2. Edit + verify sequences -> collapsed into 1 batch_edit(verify) call.
  let idx = 0;
  while (idx < totalToolCalls) {
    const current = calls[idx]!;
    if (consumed[current.index] || current.kind !== 'edit') {
      idx += 1;
      continue;
    }

    const editRun: ParsedToolCall[] = [current];
    let probe = idx + 1;
    while (probe < totalToolCalls) {
      const next = calls[probe]!;
      if (consumed[next.index]) {
        probe += 1;
        continue;
      }
      if (next.kind === 'edit' && next.turnIndex - editRun[editRun.length - 1]!.turnIndex <= 1) {
        editRun.push(next);
        probe += 1;
        continue;
      }
      break;
    }

    let checkCandidate: ParsedToolCall | undefined;
    while (probe < totalToolCalls) {
      const next = calls[probe]!;
      if (consumed[next.index]) {
        probe += 1;
        continue;
      }
      if (next.kind === 'check' && next.turnIndex - editRun[editRun.length - 1]!.turnIndex <= 1) {
        checkCandidate = next;
      }
      break;
    }

    if (checkCandidate) {
      const group = [...editRun, checkCandidate];
      for (const item of group) {
        consumed[item.index] = true;
      }
      breakdown.editVerifyBursts += 1;
      batchableCalls += group.length;
      projectedForBursts += 1;
      estimatedTurnsSaved += Math.max(0, countDistinctTurns(group) - 1);
      idx = probe + 1;
      continue;
    }

    idx = probe;
  }

  // 3. Search, multi-read, and multi-check bursts within/across adjacent turns,
  // broken at edit boundaries or >1 turn gaps.
  const targetKinds: ReadonlyArray<ToolCategory> = ['search', 'read', 'check'];
  const activeGroups: Record<'search' | 'read' | 'check', ParsedToolCall[]> = {
    search: [],
    read: [],
    check: [],
  };

  const flushKind = (kind: 'search' | 'read' | 'check'): void => {
    const group = activeGroups[kind];
    if (group.length >= 2) {
      for (const item of group) {
        consumed[item.index] = true;
      }
      if (kind === 'search') breakdown.searchBursts += 1;
      if (kind === 'read') breakdown.readBursts += 1;
      if (kind === 'check') breakdown.checkBursts += 1;
      batchableCalls += group.length;
      projectedForBursts += 1;
      estimatedTurnsSaved += Math.max(0, countDistinctTurns(group) - 1);
    }
    activeGroups[kind] = [];
  };

  const flushAll = (): void => {
    for (const kind of targetKinds) {
      if (kind === 'search' || kind === 'read' || kind === 'check') {
        flushKind(kind);
      }
    }
  };

  for (const call of calls) {
    if (consumed[call.index]) {
      flushAll();
      continue;
    }
    if (call.kind === 'edit') {
      flushAll();
      continue;
    }
    if (call.kind === 'search' || call.kind === 'read' || call.kind === 'check') {
      const existing = activeGroups[call.kind];
      const prev = existing[existing.length - 1];
      if (prev && call.turnIndex - prev.turnIndex > 1) {
        flushKind(call.kind);
      }
      activeGroups[call.kind].push(call);
      continue;
    }
    // An 'other' call in a later turn separates bursts.
    for (const kind of ['search', 'read', 'check'] as const) {
      const existing = activeGroups[kind];
      const prev = existing[existing.length - 1];
      if (prev && call.turnIndex - prev.turnIndex > 1) {
        flushKind(kind);
      }
    }
  }
  flushAll();

  const unbatchedCalls = totalToolCalls - batchableCalls;
  const projectedTurnlessCalls = unbatchedCalls + projectedForBursts;
  const callsSaved = totalToolCalls - projectedTurnlessCalls;
  const callsSavedPct = roundOneDecimal((callsSaved / totalToolCalls) * 100);
  const estimatedTokensSaved =
    Math.floor(oversizedExcessChars / CHARS_PER_TOKEN) +
    callsSaved * SAVED_CALL_OVERHEAD_TOKENS +
    estimatedTurnsSaved * SAVED_TURN_OVERHEAD_TOKENS;

  return {
    host,
    totalToolCalls,
    batchableCalls,
    projectedTurnlessCalls,
    callsSaved,
    callsSavedPct,
    estimatedTurnsSaved,
    estimatedTokensSaved,
    oversizedToolOutputs: oversizedOutputs,
    burstBreakdown: breakdown,
  };
}

/**
 * Pure parser and burst analyzer for Claude Code JSONL transcript lines.
 */
export function analyzeClaudeLines(lines: readonly string[]): SessionAnalysis {
  const rawInvocations: RawToolInvocation[] = [];
  let turnIndex = -1;
  let lastMessageId = '';
  let oversizedOutputs = 0;
  let oversizedExcessChars = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    let entry: Record<string, unknown>;
    try {
      entry = asRecord(JSON.parse(trimmed));
    } catch {
      continue;
    }

    const message = asRecord(entry.message);
    const role = typeof message.role === 'string' ? message.role : typeof entry.role === 'string' ? entry.role : '';
    const content = Array.isArray(message.content)
      ? message.content
      : Array.isArray(entry.content)
        ? entry.content
        : [];

    if (role === 'assistant' || entry.type === 'assistant') {
      const toolUses = content.filter((item) => asRecord(item).type === 'tool_use');
      if (toolUses.length > 0) {
        const msgId = typeof message.id === 'string' ? message.id : '';
        if (!msgId || msgId !== lastMessageId || turnIndex < 0) {
          turnIndex += 1;
          lastMessageId = msgId;
        }
        for (const item of toolUses) {
          const rec = asRecord(item);
          const name = typeof rec.name === 'string' ? rec.name : '';
          if (!name) continue;
          rawInvocations.push({
            turnIndex,
            name,
            input: asRecord(rec.input),
          });
        }
      }
      continue;
    }

    for (const item of content) {
      const rec = asRecord(item);
      if (rec.type !== 'tool_result') continue;
      const len = measureContentCharLength(rec.content);
      if (len > OVERSIZED_OUTPUT_CHARS) {
        oversizedOutputs += 1;
        oversizedExcessChars += len - OVERSIZED_OUTPUT_CHARS;
      }
    }
  }

  return analyzeSession('claude', rawInvocations, oversizedOutputs, oversizedExcessChars);
}

/**
 * Pure parser and burst analyzer for OMP JSONL transcript lines.
 */
export function analyzeOmpLines(lines: readonly string[]): SessionAnalysis {
  const rawInvocations: RawToolInvocation[] = [];
  let turnIndex = -1;
  let oversizedOutputs = 0;
  let oversizedExcessChars = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    let entry: Record<string, unknown>;
    try {
      entry = asRecord(JSON.parse(trimmed));
    } catch {
      continue;
    }

    if (entry.type !== 'message') {
      continue;
    }

    const message = asRecord(entry.message);
    const role = typeof message.role === 'string' ? message.role : '';
    const content = Array.isArray(message.content) ? message.content : [];

    if (role === 'assistant') {
      const toolCalls = content.filter((item) => {
        const t = asRecord(item).type;
        return t === 'toolCall' || t === 'tool_use';
      });
      if (toolCalls.length > 0) {
        turnIndex += 1;
        for (const item of toolCalls) {
          const rec = asRecord(item);
          const name = typeof rec.name === 'string' ? rec.name : '';
          if (!name) continue;
          const args = rec.arguments !== undefined ? asRecord(rec.arguments) : asRecord(rec.input);
          rawInvocations.push({
            turnIndex,
            name,
            input: args,
          });
        }
      }
      continue;
    }

    if (role === 'toolResult' || role === 'tool') {
      const len = measureContentCharLength(message.content);
      if (len > OVERSIZED_OUTPUT_CHARS) {
        oversizedOutputs += 1;
        oversizedExcessChars += len - OVERSIZED_OUTPUT_CHARS;
      }
      continue;
    }

    if (role === 'user') {
      for (const item of content) {
        const rec = asRecord(item);
        if (rec.type !== 'tool_result' && rec.type !== 'toolResult') continue;
        const len = measureContentCharLength(rec.content);
        if (len > OVERSIZED_OUTPUT_CHARS) {
          oversizedOutputs += 1;
          oversizedExcessChars += len - OVERSIZED_OUTPUT_CHARS;
        }
      }
    }
  }

  return analyzeSession('omp', rawInvocations, oversizedOutputs, oversizedExcessChars);
}

function parseLooseToolInput(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return {};
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Custom tool calls like Codex `exec` may pass raw command text instead of JSON.
    }
    return { command: trimmed };
  }
  return {};
}

/**
 * Pure parser and burst analyzer for Codex rollout JSONL transcript lines.
 */
export function analyzeCodexLines(lines: readonly string[]): SessionAnalysis {
  const rawInvocations: RawToolInvocation[] = [];
  let turnIndex = 0;
  let inToolBatch = false;
  let oversizedOutputs = 0;
  let oversizedExcessChars = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    let entry: Record<string, unknown>;
    try {
      entry = asRecord(JSON.parse(trimmed));
    } catch {
      continue;
    }

    const payload = asRecord(entry.payload);
    if (entry.type === 'event_msg') {
      if (payload.type === 'task_started' || payload.type === 'agent_message') {
        inToolBatch = false;
      }
      continue;
    }

    if (entry.type !== 'response_item') continue;

    if (payload.type === 'function_call' || payload.type === 'custom_tool_call') {
      const name = typeof payload.name === 'string' ? payload.name : '';
      if (!name) continue;
      if (!inToolBatch) {
        turnIndex += 1;
        inToolBatch = true;
      }
      const input = parseLooseToolInput(payload.arguments ?? payload.input);
      rawInvocations.push({ turnIndex, name, input });
      continue;
    }

    if (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output') {
      inToolBatch = false;
      const len = measureContentCharLength(payload.output);
      if (len > OVERSIZED_OUTPUT_CHARS) {
        oversizedOutputs += 1;
        oversizedExcessChars += len - OVERSIZED_OUTPUT_CHARS;
      }
    }
  }

  return analyzeSession('codex', rawInvocations, oversizedOutputs, oversizedExcessChars);
}

/**
 * Pure parser and burst analyzer for Antigravity transcript.jsonl lines.
 */
export function analyzeAntigravityLines(lines: readonly string[]): SessionAnalysis {
  const rawInvocations: RawToolInvocation[] = [];
  let turnIndex = -1;
  let oversizedOutputs = 0;
  let oversizedExcessChars = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    let entry: Record<string, unknown>;
    try {
      entry = asRecord(JSON.parse(trimmed));
    } catch {
      continue;
    }

    if (entry.type === 'PLANNER_RESPONSE' && Array.isArray(entry.tool_calls) && entry.tool_calls.length > 0) {
      turnIndex += 1;
      for (const tc of entry.tool_calls) {
        const rec = asRecord(tc);
        const name = typeof rec.name === 'string' ? rec.name : '';
        if (!name) continue;
        const input = parseLooseToolInput(rec.args ?? rec.arguments ?? rec.input);
        rawInvocations.push({ turnIndex, name, input });
      }
      continue;
    }

    if (entry.type === 'GENERIC' || entry.type === 'TOOL_RESPONSE') {
      const source = typeof entry.source === 'string' ? entry.source.toUpperCase() : '';
      if (source === 'MODEL' || source === 'USER') continue;
      const len = measureContentCharLength(entry.content);
      if (len > OVERSIZED_OUTPUT_CHARS) {
        oversizedOutputs += 1;
        oversizedExcessChars += len - OVERSIZED_OUTPUT_CHARS;
      }
    }
  }

  return analyzeSession('antigravity', rawInvocations, oversizedOutputs, oversizedExcessChars);
}

function sumOf(sessions: readonly SessionAnalysis[], pick: (s: SessionAnalysis) => number): number {
  return sessions.reduce((total, session) => total + pick(session), 0);
}

function average(total: number, count: number): number {
  return count > 0 ? roundOneDecimal(total / count) : 0;
}

function summarizeCohort(sessions: readonly SessionAnalysis[]): CohortSummary {
  const calls = sumOf(sessions, (s) => s.totalToolCalls);
  const turns = sumOf(sessions, (s) => s.toolTurns);
  const missed = sumOf(sessions, (s) => s.callsSaved);
  return {
    sessions: sessions.length,
    avgToolCallsPerSession: average(calls, sessions.length),
    avgToolTurnsPerSession: average(turns, sessions.length),
    avgToolCallsPerTurn: average(calls, turns),
    avgMissedBatchableCallsPerSession: average(missed, sessions.length),
    missedBatchablePct: calls > 0 ? roundOneDecimal((missed / calls) * 100) : 0,
    avgOversizedOutputsPerSession: average(sumOf(sessions, (s) => s.oversizedToolOutputs), sessions.length),
  };
}

function totalTurnlessCalls(session: SessionAnalysis): number {
  return Object.values(session.turnlessToolCounts).reduce((total, count) => total + count, 0);
}

function summarizeTurnlessUsage(sessions: readonly SessionAnalysis[]): TurnlessUsageSummary {
  const toolCounts: Record<string, number> = {};
  for (const session of sessions) {
    for (const [tool, count] of Object.entries(session.turnlessToolCounts)) {
      toolCounts[tool] = (toolCounts[tool] ?? 0) + count;
    }
  }
  const sortedToolCounts = Object.fromEntries(Object.entries(toolCounts).sort(([, a], [, b]) => b - a));
  const withTurnless = sessions.filter((s) => totalTurnlessCalls(s) > 0);
  const withoutTurnless = sessions.filter((s) => totalTurnlessCalls(s) === 0);
  return {
    sessionsUsingTurnless: withTurnless.length,
    turnlessCalls: sumOf(sessions, totalTurnlessCalls),
    toolCounts: sortedToolCounts,
    withTurnless: summarizeCohort(withTurnless),
    withoutTurnless: summarizeCohort(withoutTurnless),
  };
}

export function aggregateHostAnalyses(sessions: readonly SessionAnalysis[]): HostAnalysisSummary {
  const breakdown: BurstBreakdown = {
    searchBursts: 0,
    readBursts: 0,
    editVerifyBursts: 0,
    checkBursts: 0,
    coldStartBursts: 0,
  };

  let totalToolCalls = 0;
  let batchableCalls = 0;
  let projectedTurnlessCalls = 0;
  let estimatedTurnsSaved = 0;
  let estimatedTokensSaved = 0;
  let oversizedToolOutputs = 0;

  for (const session of sessions) {
    totalToolCalls += session.totalToolCalls;
    batchableCalls += session.batchableCalls;
    projectedTurnlessCalls += session.projectedTurnlessCalls;
    estimatedTurnsSaved += session.estimatedTurnsSaved;
    estimatedTokensSaved += session.estimatedTokensSaved;
    oversizedToolOutputs += session.oversizedToolOutputs;
    breakdown.searchBursts += session.burstBreakdown.searchBursts;
    breakdown.readBursts += session.burstBreakdown.readBursts;
    breakdown.editVerifyBursts += session.burstBreakdown.editVerifyBursts;
    breakdown.checkBursts += session.burstBreakdown.checkBursts;
    breakdown.coldStartBursts += session.burstBreakdown.coldStartBursts;
  }

  const callsSaved = totalToolCalls - projectedTurnlessCalls;
  const callsSavedPct = totalToolCalls > 0 ? roundOneDecimal((callsSaved / totalToolCalls) * 100) : 0;

  return {
    sessionsAnalyzed: sessions.length,
    totalToolCalls,
    batchableCalls,
    projectedTurnlessCalls,
    callsSaved,
    callsSavedPct,
    estimatedTurnsSaved,
    estimatedTokensSaved,
    oversizedToolOutputs,
    burstBreakdown: breakdown,
    turnlessUsage: summarizeTurnlessUsage(sessions),
  };
}

export function buildOfflineReport(
  claudeSessions: readonly SessionAnalysis[],
  ompSessions: readonly SessionAnalysis[],
  codexSessions: readonly SessionAnalysis[] = [],
  antigravitySessions: readonly SessionAnalysis[] = [],
): OfflineBenchmarkReport {
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    methodology: {
      estimatedOnly: true,
      charsPerToken: CHARS_PER_TOKEN,
      savedCallOverheadTokens: SAVED_CALL_OVERHEAD_TOKENS,
      savedTurnOverheadTokens: SAVED_TURN_OVERHEAD_TOKENS,
      oversizedOutputCapChars: OVERSIZED_OUTPUT_CHARS,
      note:
        'Estimated call, turn, and token savings derived from burst patterns; not billed telemetry. '
        + 'turnlessUsage counts real turnless MCP calls; its with/without cohort comparison is correlational, not causal.',
    },
    hosts: {
      claude: aggregateHostAnalyses(claudeSessions),
      omp: aggregateHostAnalyses(ompSessions),
      codex: aggregateHostAnalyses(codexSessions),
      antigravity: aggregateHostAnalyses(antigravitySessions),
    },
    combined: aggregateHostAnalyses([
      ...claudeSessions,
      ...ompSessions,
      ...codexSessions,
      ...antigravitySessions,
    ]),
  };
}

/**
 * Throws if serialized report text leaks local paths, home directories, usernames, or hostnames.
 */
export function assertSanitizedReport(jsonText: string): void {
  if (!jsonText || typeof jsonText !== 'string') {
    throw new Error('Sanitization check failed: report text must be a non-empty string');
  }

  const lower = jsonText.toLowerCase();

  if (/[a-z]:[\\/]/i.test(jsonText)) {
    throw new Error('Sanitization check failed: Windows drive path detected');
  }

  const forbiddenPrefixes = ['/users/', '\\users\\', '/home/', '\\home\\', '/private/var/'];
  for (const prefix of forbiddenPrefixes) {
    if (lower.includes(prefix)) {
      throw new Error(`Sanitization check failed: forbidden directory prefix (${prefix})`);
    }
  }

  const home = os.homedir();
  if (home) {
    const homeVariants = new Set([
      home.toLowerCase(),
      home.replace(/\\/g, '/').toLowerCase(),
      home.replace(/\\/g, '\\\\').toLowerCase(),
    ]);
    for (const variant of homeVariants) {
      if (variant.length >= 3 && lower.includes(variant)) {
        throw new Error('Sanitization check failed: local home directory detected');
      }
    }
  }

  const userCandidates = new Set<string>();
  try {
    const info = os.userInfo();
    if (info.username) userCandidates.add(info.username);
  } catch {
    // userInfo may fail in minimal containers
  }
  if (process.env.USERNAME) userCandidates.add(process.env.USERNAME);
  if (process.env.USER) userCandidates.add(process.env.USER);

  for (const candidate of userCandidates) {
    if (candidate.length >= 3 && lower.includes(candidate.toLowerCase())) {
      throw new Error('Sanitization check failed: local username detected');
    }
  }

  const hostname = os.hostname();
  if (hostname && hostname.length >= 4 && lower.includes(hostname.toLowerCase())) {
    throw new Error('Sanitization check failed: local hostname detected');
  }
}

export function collectTranscriptFiles(
  rootDir: string,
  options: { excludeSubagents?: boolean; minBytes?: number } = {},
): string[] {
  const excludeSubagents = options.excludeSubagents ?? true;
  const minBytes = options.minBytes ?? 256;

  if (!fs.existsSync(rootDir)) {
    return [];
  }

  const results: string[] = [];
  const stack: string[] = [rootDir];

  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (excludeSubagents && entry.name === 'subagents') {
          continue;
        }
        stack.push(fullPath);
        continue;
      }

      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) {
        continue;
      }
      if (excludeSubagents && entry.name.startsWith('agent-')) {
        continue;
      }

      try {
        const stat = fs.statSync(fullPath);
        if (stat.size >= minBytes) {
          results.push(fullPath);
        }
      } catch {
        continue;
      }
    }
  }

  results.sort();
  return results;
}

function parseCliArgs(argv: readonly string[]): {
  outPath?: string;
  includeSubagents: boolean;
  minCalls: number;
} {
  let outPath: string | undefined;
  let includeSubagents = false;
  let minCalls = 1;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--help' || arg === '-h') {
      process.stdout.write('Usage: offline-analyze [--out <path>] [--include-subagents] [--min-calls <n>]\n');
      process.exit(0);
    }
    if (arg === '--out' && argv[i + 1]) {
      outPath = argv[i + 1]!;
      i += 1;
      continue;
    }
    if (arg === '--include-subagents') {
      includeSubagents = true;
      continue;
    }
    if (arg === '--min-calls' && argv[i + 1]) {
      const parsed = Number(argv[i + 1]);
      if (Number.isFinite(parsed) && parsed >= 0) {
        minCalls = Math.floor(parsed);
      }
      i += 1;
    }
  }

  return { outPath, includeSubagents, minCalls };
}

export function runOfflineCli(argv: readonly string[] = process.argv.slice(2)): void {
  const opts = parseCliArgs(argv);
  const home = os.homedir();
  const claudeDir = path.join(home, '.claude', 'projects');
  const ompDir = path.join(home, '.omp', 'agent', 'sessions');
  const codexDir = path.join(home, '.codex', 'sessions');
  const agyDir = path.join(home, '.gemini', 'antigravity-cli', 'brain');

  const analyzeFiles = (
    files: readonly string[],
    analyzer: (lines: readonly string[]) => SessionAnalysis,
  ): SessionAnalysis[] => {
    const out: SessionAnalysis[] = [];
    for (const file of files) {
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
      const analysis = analyzer(lines);
      if (analysis.totalToolCalls >= opts.minCalls) {
        out.push(analysis);
      }
    }
    return out;
  };

  const claudeSessions = analyzeFiles(
    collectTranscriptFiles(claudeDir, { excludeSubagents: !opts.includeSubagents }),
    analyzeClaudeLines,
  );
  const ompSessions = analyzeFiles(
    collectTranscriptFiles(ompDir, { excludeSubagents: !opts.includeSubagents }),
    analyzeOmpLines,
  );
  const codexSessions = analyzeFiles(
    collectTranscriptFiles(codexDir, { excludeSubagents: !opts.includeSubagents }),
    analyzeCodexLines,
  );
  const agyFiles = collectTranscriptFiles(agyDir, { excludeSubagents: !opts.includeSubagents })
    .filter((f) => path.basename(f) === 'transcript.jsonl');
  const agySessions = analyzeFiles(agyFiles, analyzeAntigravityLines);

  const report = buildOfflineReport(claudeSessions, ompSessions, codexSessions, agySessions);
  const jsonText = `${JSON.stringify(report, null, 2)}\n`;
  assertSanitizedReport(jsonText);

  if (opts.outPath) {
    const resolvedOut = path.resolve(opts.outPath);
    fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
    fs.writeFileSync(resolvedOut, jsonText, 'utf8');
    const summary = report.combined;
    process.stdout.write(
      `Offline benchmark complete: sessions=${summary.sessionsAnalyzed}, calls=${summary.totalToolCalls}, ` +
        `projected=${summary.projectedTurnlessCalls}, saved=${summary.callsSaved} (${summary.callsSavedPct}%), ` +
        `estTurnsSaved=${summary.estimatedTurnsSaved}, estTokensSaved=${summary.estimatedTokensSaved}, ` +
        `oversizedOutputs=${summary.oversizedToolOutputs}, ` +
        `turnlessSessions=${summary.turnlessUsage.sessionsUsingTurnless}, turnlessCalls=${summary.turnlessUsage.turnlessCalls}\n`,
    );
    return;
  }

  process.stdout.write(jsonText);
}

function isMainEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  const base = path.basename(entry).toLowerCase();
  if (!base.startsWith('offline-analyze')) return false;
  const left = import.meta.url;
  const right = pathToFileURL(path.resolve(entry)).href;
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

if (isMainEntry()) {
  runOfflineCli();
}
