import fs from 'node:fs';
import path from 'node:path';
import { capOutput } from '../core/budget.js';
import { detectLineEnding, isBinaryBuffer, normalizeLineEndings, writeFileAtomic } from '../core/fs-utils.js';
import { execCommand } from '../core/process.js';
import { checkCommandSafety, resolveSafePath } from '../core/safety.js';
import type { McpToolDefinition, ToolCallResult } from '../mcp/server.js';

interface HunkInput {
  target: string;
  replacement: string;
  startLine?: number;
  endLine?: number;
  replaceAll?: boolean;
}

interface EditEntryInput {
  path: string;
  hunks?: HunkInput[];
  create?: string;
  overwrite?: boolean;
}

interface PlannedSpan {
  start: number;
  end: number;
  replacement: string;
  hunkIndex: number;
}

interface PlannedWrite {
  absPath: string;
  relPath: string;
  mode: 'create' | 'overwrite' | 'edit';
  hunksApplied: number;
  finalContent: string;
  diffPreview: string;
  existedBefore: boolean;
  originalBuffer?: Buffer;
}

const MAX_EDITS = 30;
const MIN_VERIFY_TIMEOUT_MS = 1000;
const MAX_VERIFY_TIMEOUT_MS = 300_000;
const DEFAULT_VERIFY_TIMEOUT_SEC = 60;

function errorResult(message: string): ToolCallResult {
  return {
    content: [{ type: 'text', text: message }],
    isError: true,
  };
}

function resolveRootCwd(rawCwd: unknown, defaultCwd: string): { ok: true; cwd: string } | { ok: false; error: string } {
  if (rawCwd === undefined) {
    const check = resolveSafePath(defaultCwd, '.');
    if (!check.ok) return { ok: false, error: check.error };
    if (!fs.existsSync(check.resolved) || !fs.statSync(check.resolved).isDirectory()) {
      return { ok: false, error: `Workspace cwd is not a directory: ${defaultCwd}` };
    }
    return { ok: true, cwd: check.resolved };
  }
  if (typeof rawCwd !== 'string' || rawCwd.trim().length === 0) {
    return { ok: false, error: 'cwd must be a non-empty string' };
  }
  const check = resolveSafePath(defaultCwd, rawCwd);
  if (!check.ok) return { ok: false, error: check.error };
  if (!fs.existsSync(check.resolved) || !fs.statSync(check.resolved).isDirectory()) {
    return { ok: false, error: `cwd is not an existing directory: ${rawCwd}` };
  }
  return { ok: true, cwd: check.resolved };
}

function buildLineStarts(contentLf: string): number[] {
  const starts: number[] = [0];
  for (let i = 0; i < contentLf.length; i++) {
    if (contentLf.charCodeAt(i) === 10) {
      starts.push(i + 1);
    }
  }
  return starts;
}

function offsetToLine(lineStarts: number[], offset: number): number {
  let low = 0;
  let high = lineStarts.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (lineStarts[mid]! <= offset) {
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return high + 1;
}

function scoreLineSimilarity(candidate: string, query: string): number {
  const a = candidate.trim();
  const b = query.trim();
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.includes(b) || b.includes(a)) {
    return 0.85 * (Math.min(a.length, b.length) / Math.max(a.length, b.length));
  }
  const tokensA = new Set(a.split(/\s+/).filter(Boolean));
  const tokensB = b.split(/\s+/).filter(Boolean);
  if (tokensA.size === 0 || tokensB.length === 0) return 0;
  let shared = 0;
  for (const token of tokensB) {
    if (tokensA.has(token)) shared++;
  }
  return (2 * shared) / (tokensA.size + tokensB.length);
}

function findClosestLineHint(
  contentLf: string,
  lineStarts: number[],
  targetLf: string,
  hasRange: boolean,
): string {
  if (hasRange) {
    const fullIdx = contentLf.indexOf(targetLf);
    if (fullIdx !== -1) {
      const foundLine = offsetToLine(lineStarts, fullIdx);
      return `target exists outside given line range at line ${foundLine}`;
    }
  }

  const lines = contentLf.split('\n');
  const targetLines = targetLf.split('\n');
  const needle = targetLines.find((l) => l.trim().length > 0) ?? targetLines[0] ?? '';
  let bestLine = 1;
  let bestScore = 0;

  for (let i = 0; i < lines.length; i++) {
    const score = scoreLineSimilarity(lines[i]!, needle);
    if (score > bestScore) {
      bestScore = score;
      bestLine = i + 1;
    }
  }

  if (bestScore < 0.25) {
    return 'no similar line found in file';
  }
  const preview = lines[bestLine - 1]!.trim().slice(0, 80);
  return `closest match near line ${bestLine}: "${preview}"`;
}

function findOccurrences(
  contentLf: string,
  targetLf: string,
  sliceStart: number,
  sliceEnd: number,
  allowOverlapping: boolean,
): number[] {
  const matches: number[] = [];
  let searchFrom = sliceStart;
  const step = allowOverlapping ? 1 : targetLf.length;

  while (searchFrom <= sliceEnd - targetLf.length) {
    const found = contentLf.indexOf(targetLf, searchFrom);
    if (found === -1 || found + targetLf.length > sliceEnd) break;
    matches.push(found);
    searchFrom = found + step;
  }

  return matches;
}

function buildHunkPreview(
  originalLf: string,
  lineStarts: number[],
  spans: PlannedSpan[],
): string {
  const lines = originalLf.split('\n');
  const chunks: string[] = [];

  for (const span of spans.slice(0, 5)) {
    const startLine = offsetToLine(lineStarts, span.start);
    const endOffset = span.end > span.start ? span.end - 1 : span.start;
    const endLine = offsetToLine(lineStarts, endOffset);
    const ctxBefore = Math.max(1, startLine - 1);
    const ctxAfter = Math.min(lines.length, endLine + 1);

    chunks.push(`@@ lines ${startLine}-${endLine} @@`);
    if (ctxBefore < startLine) {
      chunks.push(`  ${lines[ctxBefore - 1]}`);
    }
    const oldBlock = originalLf.slice(span.start, span.end).split('\n');
    for (const line of oldBlock.slice(0, 6)) {
      chunks.push(`- ${line}`);
    }
    if (oldBlock.length > 6) {
      chunks.push(`- ... (${oldBlock.length - 6} more lines)`);
    }
    const newBlock = span.replacement.split('\n');
    for (const line of newBlock.slice(0, 6)) {
      chunks.push(`+ ${line}`);
    }
    if (newBlock.length > 6) {
      chunks.push(`+ ... (${newBlock.length - 6} more lines)`);
    }
    if (ctxAfter > endLine) {
      chunks.push(`  ${lines[ctxAfter - 1]}`);
    }
  }

  if (spans.length > 5) {
    chunks.push(`... (${spans.length - 5} more hunks omitted)`);
  }
  return chunks.join('\n');
}

function buildCreatePreview(content: string): string {
  const lines = normalizeLineEndings(content, '\n').split('\n');
  const shown = lines.slice(0, 6).map((l) => `+ ${l}`);
  if (lines.length > 6) {
    shown.push(`+ ... (${lines.length - 6} more lines)`);
  }
  return shown.join('\n');
}

function validateAndPlanHunks(
  rawHunks: unknown,
  relPath: string,
  absPath: string,
): { ok: true; plan: PlannedWrite } | { ok: false; error: string } {
  if (!Array.isArray(rawHunks) || rawHunks.length === 0) {
    return { ok: false, error: `Edit for ${relPath} must provide a non-empty hunks array` };
  }

  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(absPath);
  } catch {
    return { ok: false, error: `Target file does not exist: ${relPath}` };
  }
  if (stat.isDirectory()) {
    return { ok: false, error: `Target path is a directory: ${relPath}` };
  }
  if (!stat.isFile()) {
    return { ok: false, error: `Target path is not a regular file: ${relPath}` };
  }

  const originalBuffer = fs.readFileSync(absPath);
  if (isBinaryBuffer(originalBuffer)) {
    return { ok: false, error: `Cannot edit binary file: ${relPath}` };
  }

  const rawText = originalBuffer.toString('utf8');
  const eol = detectLineEnding(rawText);
  const contentLf = normalizeLineEndings(rawText, '\n');
  const lineStarts = buildLineStarts(contentLf);
  const totalLines = lineStarts.length;
  const spans: PlannedSpan[] = [];

  for (let i = 0; i < rawHunks.length; i++) {
    const raw = rawHunks[i] as Record<string, unknown> | null;
    if (!raw || typeof raw !== 'object') {
      return { ok: false, error: `Invalid hunk #${i + 1} in ${relPath}` };
    }
    const rawTarget = raw.target ?? raw.old_string ?? raw.oldText;
    const rawReplacement = raw.replacement ?? raw.new_string ?? raw.newText;
    if (typeof rawTarget !== 'string' || rawTarget.length === 0) {
      return { ok: false, error: `Hunk #${i + 1} in ${relPath} requires a non-empty target string` };
    }
    if (typeof rawReplacement !== 'string') {
      return { ok: false, error: `Hunk #${i + 1} in ${relPath} requires a replacement string` };
    }
    if (raw.replaceAll !== undefined && typeof raw.replaceAll !== 'boolean') {
      return { ok: false, error: `Hunk #${i + 1} in ${relPath} replaceAll must be boolean` };
    }

    const startLine = raw.startLine;
    const endLine = raw.endLine;
    if (startLine !== undefined && (typeof startLine !== 'number' || !Number.isInteger(startLine) || startLine < 1)) {
      return { ok: false, error: `Hunk #${i + 1} in ${relPath} startLine must be an integer >= 1` };
    }
    if (endLine !== undefined && (typeof endLine !== 'number' || !Number.isInteger(endLine) || endLine < 1)) {
      return { ok: false, error: `Hunk #${i + 1} in ${relPath} endLine must be an integer >= 1` };
    }
    if (startLine !== undefined && endLine !== undefined && startLine > endLine) {
      return { ok: false, error: `Hunk #${i + 1} in ${relPath} has startLine (${startLine}) > endLine (${endLine})` };
    }

    const hasRange = startLine !== undefined || endLine !== undefined;
    const effStart = startLine ?? 1;
    const effEnd = Math.min(totalLines, endLine ?? totalLines);
    if (effStart > totalLines || effStart > effEnd) {
      return {
        ok: false,
        error: `Hunk #${i + 1} in ${relPath} line range [${effStart}, ${effEnd}] is outside file (${totalLines} lines)`,
      };
    }

    const sliceStart = lineStarts[effStart - 1]!;
    const sliceEnd = effEnd < totalLines ? lineStarts[effEnd]! : contentLf.length;
    const targetLf = normalizeLineEndings(rawTarget, '\n');
    const replacementLf = normalizeLineEndings(rawReplacement, '\n');
    const replaceAll = raw.replaceAll === true;

    const matches = findOccurrences(contentLf, targetLf, sliceStart, sliceEnd, !replaceAll);
    if (matches.length === 0) {
      const hint = findClosestLineHint(contentLf, lineStarts, targetLf, hasRange);
      return {
        ok: false,
        error: `Hunk #${i + 1} target not found in ${relPath} (${hint})`,
      };
    }
    if (matches.length > 1 && !replaceAll) {
      const lines = matches.map((offset) => offsetToLine(lineStarts, offset));
      return {
        ok: false,
        error: `Hunk #${i + 1} in ${relPath} matched ${matches.length} times (lines ${lines.join(', ')}); pass startLine/endLine or replaceAll: true`,
      };
    }

    for (const offset of matches) {
      spans.push({
        start: offset,
        end: offset + targetLf.length,
        replacement: replacementLf,
        hunkIndex: i + 1,
      });
    }
  }

  spans.sort((a, b) => (a.start !== b.start ? a.start - b.start : a.end - b.end));
  for (let i = 1; i < spans.length; i++) {
    const prev = spans[i - 1]!;
    const curr = spans[i]!;
    if (prev.end > curr.start) {
      return {
        ok: false,
        error: `Overlapping hunks #${prev.hunkIndex} and #${curr.hunkIndex} in ${relPath}`,
      };
    }
  }

  const parts: string[] = [];
  let cursor = 0;
  for (const span of spans) {
    parts.push(contentLf.slice(cursor, span.start));
    parts.push(span.replacement);
    cursor = span.end;
  }
  parts.push(contentLf.slice(cursor));

  const finalContent = normalizeLineEndings(parts.join(''), eol);
  return {
    ok: true,
    plan: {
      absPath,
      relPath,
      mode: 'edit',
      hunksApplied: rawHunks.length,
      finalContent,
      diffPreview: buildHunkPreview(contentLf, lineStarts, spans),
      existedBefore: true,
      originalBuffer,
    },
  };
}

function validateAndPlanCreate(
  rawCreate: unknown,
  rawOverwrite: unknown,
  relPath: string,
  absPath: string,
): { ok: true; plan: PlannedWrite } | { ok: false; error: string } {
  if (typeof rawCreate !== 'string') {
    return { ok: false, error: `Edit for ${relPath} create must be a string` };
  }
  if (rawOverwrite !== undefined && typeof rawOverwrite !== 'boolean') {
    return { ok: false, error: `Edit for ${relPath} overwrite must be a boolean` };
  }

  const overwrite = rawOverwrite === true;
  let existedBefore = false;
  let originalBuffer: Buffer | undefined;

  try {
    const stat = fs.lstatSync(absPath);
    if (stat.isDirectory()) {
      return { ok: false, error: `Cannot overwrite directory: ${relPath}` };
    }
    existedBefore = true;
    if (!overwrite) {
      return { ok: false, error: `File already exists (set overwrite: true to replace): ${relPath}` };
    }
    if (stat.isFile()) {
      originalBuffer = fs.readFileSync(absPath);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      return { ok: false, error: `Failed to inspect ${relPath}: ${(err as Error).message}` };
    }
  }

  return {
    ok: true,
    plan: {
      absPath,
      relPath,
      mode: existedBefore ? 'overwrite' : 'create',
      hunksApplied: 0,
      finalContent: rawCreate,
      diffPreview: buildCreatePreview(rawCreate),
      existedBefore,
      originalBuffer,
    },
  };
}

function rollbackWrites(written: PlannedWrite[]): string[] {
  const rollbackErrors: string[] = [];
  for (let i = written.length - 1; i >= 0; i--) {
    const item = written[i]!;
    try {
      if (item.existedBefore && item.originalBuffer !== undefined) {
        writeFileAtomic(item.absPath, item.originalBuffer);
      } else {
        fs.rmSync(item.absPath, { force: true });
      }
    } catch (err) {
      rollbackErrors.push(`${item.relPath}: ${(err as Error).message}`);
    }
  }
  return rollbackErrors;
}

function formatVerifyOutput(command: string, exitCode: number | null, timedOut: boolean, durationMs: number, stdout: string, stderr: string): string {
  const status = timedOut ? 'TIMED OUT' : exitCode === 0 ? 'PASS' : `FAIL (exit=${exitCode})`;
  const lines = [`Verify [${status}] ${command} (${durationMs}ms)`];
  const combined = [stdout.trim(), stderr.trim()].filter(Boolean).join('\n');
  if (combined.length > 0) {
    const tail = combined.split(/\r?\n/).slice(-25).join('\n');
    lines.push(tail);
  }
  return lines.join('\n');
}

const HUNK_ITEM_SCHEMA = {
  type: 'object',
  properties: {
    target: { type: 'string' },
    old_string: { type: 'string', description: 'Alias for target' },
    replacement: { type: 'string' },
    new_string: { type: 'string', description: 'Alias for replacement' },
    startLine: { type: 'integer', minimum: 1 },
    endLine: { type: 'integer', minimum: 1 },
    replaceAll: { type: 'boolean' },
  },
} as const;

export const applyEditsTool: McpToolDefinition = {
  name: 'apply_edits',
  description:
    'Atomically validate and apply multi-file edits (create or hunks) in memory before touching disk, with rollback on failure and optional safe inline verify.',
  inputSchema: {
    type: 'object',
    properties: {
      cwd: { type: 'string', description: 'Workspace root directory (defaults to server cwd).' },
      edits: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_EDITS,
        description: 'List of 1..30 per-file edit entries (create XOR hunks).',
        items: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            file_path: { type: 'string', description: 'Alias for path' },
            create: { type: 'string' },
            overwrite: { type: 'boolean' },
            hunks: {
              type: 'array',
              minItems: 1,
              items: HUNK_ITEM_SCHEMA,
            },
          },
        },
      },
      path: { type: 'string', description: 'Single-file edit shorthand for edits: [{ path, ... }]' },
      file_path: { type: 'string', description: 'Alias for single-file path' },
      create: { type: 'string' },
      overwrite: { type: 'boolean' },
      hunks: { type: 'array', minItems: 1, items: HUNK_ITEM_SCHEMA },
      target: { type: 'string', description: 'Single-hunk shorthand target text' },
      old_string: { type: 'string', description: 'Alias for single-hunk target' },
      replacement: { type: 'string', description: 'Single-hunk shorthand replacement text' },
      new_string: { type: 'string', description: 'Alias for single-hunk replacement' },
      startLine: { type: 'integer', minimum: 1 },
      endLine: { type: 'integer', minimum: 1 },
      replaceAll: { type: 'boolean' },
      dryRun: { type: 'boolean', description: 'Validate and preview diffs without writing to disk.' },
      verify: { type: 'string', description: 'Optional safe shell command to run after writing.' },
      verifyTimeoutSec: { type: 'number', description: 'Timeout in seconds for verify (default 60).' },
      maxChars: { type: 'number', description: 'Maximum response character budget.' },
    },
  },
  async handler(args: Record<string, unknown>, defaultCwd: string): Promise<ToolCallResult> {
    const rootRes = resolveRootCwd(args.cwd, defaultCwd);
    if (!rootRes.ok) {
      return errorResult(rootRes.error);
    }
    const safeCwd = rootRes.cwd;

    if (args.edits !== undefined && !Array.isArray(args.edits)) {
      return errorResult('edits must be an array');
    }

    let rawEdits: unknown[] | null = null;
    if (Array.isArray(args.edits)) {
      rawEdits = args.edits;
    } else if (typeof args.path === 'string' || typeof args.file_path === 'string') {
      rawEdits = [args];
    }

    if (!rawEdits || rawEdits.length === 0 || rawEdits.length > MAX_EDITS) {
      return errorResult(`Provide edits (1..${MAX_EDITS} entries) or top-level path with create/hunks`);
    }

    if (args.dryRun !== undefined && typeof args.dryRun !== 'boolean') {
      return errorResult('dryRun must be a boolean');
    }
    const dryRun = args.dryRun === true;

    let verifyCmd: string | undefined;
    if (args.verify !== undefined) {
      if (typeof args.verify !== 'string') {
        return errorResult('verify must be a string');
      }
      const safety = checkCommandSafety(args.verify);
      if (!safety.allowed) {
        return errorResult(`Blocked verify command (${safety.rule ?? 'unsafe'}): ${safety.reason ?? 'disallowed'}`);
      }
      verifyCmd = args.verify;
    }

    let verifyTimeoutMs = DEFAULT_VERIFY_TIMEOUT_SEC * 1000;
    if (args.verifyTimeoutSec !== undefined) {
      if (typeof args.verifyTimeoutSec !== 'number' || !Number.isFinite(args.verifyTimeoutSec) || args.verifyTimeoutSec <= 0) {
        return errorResult('verifyTimeoutSec must be a positive number');
      }
      verifyTimeoutMs = Math.min(
        Math.max(Math.round(args.verifyTimeoutSec * 1000), MIN_VERIFY_TIMEOUT_MS),
        MAX_VERIFY_TIMEOUT_MS,
      );
    }

    const maxChars = typeof args.maxChars === 'number' ? args.maxChars : undefined;

    // Phase 1: In-memory validation & planning (zero disk writes)
    const plans: PlannedWrite[] = [];
    const seenPaths = new Set<string>();

    for (let i = 0; i < rawEdits.length; i++) {
      const entry = rawEdits[i] as (EditEntryInput & Record<string, unknown>) | null;
      if (!entry || typeof entry !== 'object') {
        return errorResult(`Invalid edit entry at index ${i}`);
      }

      const rawEntryPath = entry.path ?? entry.file_path;
      const pathCheck = resolveSafePath(safeCwd, rawEntryPath as string);
      if (!pathCheck.ok) {
        return errorResult(pathCheck.error);
      }

      const dedupKey = process.platform === 'win32' ? pathCheck.resolved.toLowerCase() : pathCheck.resolved;
      if (seenPaths.has(dedupKey)) {
        return errorResult(`Duplicate path in edits batch: ${pathCheck.relative}; combine hunks into one entry`);
      }
      seenPaths.add(dedupKey);

      const hasCreate = entry.create !== undefined;
      const hasInlineHunkFields =
        entry.target !== undefined ||
        entry.old_string !== undefined ||
        entry.oldText !== undefined ||
        entry.replacement !== undefined ||
        entry.new_string !== undefined ||
        entry.newText !== undefined;
      const inlineHunk =
        entry.hunks === undefined && hasInlineHunkFields
          ? [{
              target: entry.target,
              old_string: entry.old_string,
              oldText: entry.oldText,
              replacement: entry.replacement,
              new_string: entry.new_string,
              newText: entry.newText,
              startLine: entry.startLine,
              endLine: entry.endLine,
              replaceAll: entry.replaceAll,
            }]
          : entry.hunks;
      const hasHunks = inlineHunk !== undefined;
      if (hasCreate === hasHunks) {
        return errorResult(`Edit for ${pathCheck.relative} must provide exactly one of create or hunks`);
      }

      const planned = hasCreate
        ? validateAndPlanCreate(entry.create, entry.overwrite, pathCheck.relative, pathCheck.resolved)
        : validateAndPlanHunks(inlineHunk, pathCheck.relative, pathCheck.resolved);

      if (!planned.ok) {
        return errorResult(planned.error);
      }
      plans.push(planned.plan);
    }

    // Phase 2: Atomic disk commit with rollback on any failure
    if (!dryRun) {
      const written: PlannedWrite[] = [];
      for (const plan of plans) {
        try {
          writeFileAtomic(plan.absPath, plan.finalContent);
          written.push(plan);
        } catch (err) {
          const rollbackErrors = rollbackWrites(written);
          const rollbackNote = rollbackErrors.length === 0
            ? `Rolled back ${written.length} prior write(s).`
            : `Rollback errors: ${rollbackErrors.join('; ')}`;
          return errorResult(`Write failed on ${plan.relPath}: ${(err as Error).message}. ${rollbackNote}`);
        }
      }
    }

    const totalHunks = plans.reduce((acc, p) => acc + p.hunksApplied, 0);
    const prefix = dryRun ? '[DRY RUN] ' : '';
    const sections: string[] = [
      `${prefix}Applied ${plans.length} file(s), ${totalHunks} hunk(s) (dryRun=${dryRun})`,
    ];

    for (const plan of plans) {
      const label = plan.mode === 'edit' ? `${plan.hunksApplied} hunk(s)` : plan.mode;
      sections.push(`\n--- ${plan.relPath} (${label}) ---\n${plan.diffPreview}`);
    }

    // Phase 3: Inline verify
    let verifyFailed = false;
    if (verifyCmd !== undefined && !dryRun) {
      const verifyResult = await execCommand(verifyCmd, { cwd: safeCwd, timeoutMs: verifyTimeoutMs });
      verifyFailed = verifyResult.timedOut || verifyResult.exitCode !== 0;
      sections.push(
        `\n${formatVerifyOutput(
          verifyCmd,
          verifyResult.exitCode,
          verifyResult.timedOut,
          verifyResult.durationMs,
          verifyResult.stdout,
          verifyResult.stderr,
        )}`,
      );
    }

    const capped = capOutput(sections.join('\n'), maxChars);
    return {
      content: [{ type: 'text', text: capped.text }],
      isError: verifyFailed,
    };
  },
};
