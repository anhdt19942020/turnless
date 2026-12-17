import fs from 'node:fs';
import { clampMaxChars, clipLongLine, HARD_MAX_BYTES } from '../core/budget.js';
import { isBinaryBuffer } from '../core/fs-utils.js';
import { resolveRootCwd, resolveSafePath } from '../core/safety.js';
import type { McpToolDefinition, ToolCallResult, ToolHandlerContext } from '../mcp/server.js';
import { parseFileOutline, type OutlineEntry } from './outline.js';

interface FileRangeRequest {
  path: string;
  ranges: Array<[number, number]>;
  symbols: string[];
}

/** A request with neither ranges nor symbols reads the whole file, bounded by the output budget. */
function isWholeFileRequest(req: FileRangeRequest): boolean {
  return req.ranges.length === 0 && req.symbols.length === 0;
}

interface IndexedSymbol {
  entry: OutlineEntry;
  baseName: string;
  qualifiedName: string;
}

const MAX_FILE_REQUESTS = 40;
const MAX_RANGES_PER_FILE = 30;
const MAX_SYMBOLS_PER_FILE = 30;
const MAX_READ_FILE_BYTES = 8 * 1024 * 1024;
const BLOCK_SEPARATOR = '\n\n';
// Room kept after a whole-file block for later blocks' headers and the truncation footer.
const WHOLE_FILE_RESERVE_CHARS = 200;
const MIN_CLIPPED_LINE_CHARS = 80;
const SPEC_RE = /^(.*):(\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*)$/;

function parseSpecString(spec: string): { ok: true; req: FileRangeRequest } | { ok: false; error: string } {
  const trimmed = spec.trim();
  const match = SPEC_RE.exec(trimmed);
  if (!match) {
    return {
      ok: false,
      error: `Invalid range spec "${spec}"; expected "path/to/file:start-end,start2-end2"`,
    };
  }

  const filePath = match[1]!.trim();
  const rangePart = match[2]!;
  if (!filePath) {
    return { ok: false, error: `Missing file path in range spec "${spec}"` };
  }

  const ranges: Array<[number, number]> = [];
  for (const token of rangePart.split(',')) {
    const dashIdx = token.indexOf('-');
    if (dashIdx === -1) {
      const line = Number.parseInt(token, 10);
      ranges.push([line, line]);
    } else {
      const start = Number.parseInt(token.slice(0, dashIdx), 10);
      const end = Number.parseInt(token.slice(dashIdx + 1), 10);
      ranges.push([start, end]);
    }
  }

  return { ok: true, req: { path: filePath, ranges, symbols: [] } };
}

function parseRangeList(
  rawRanges: unknown,
  label: string,
): { ok: true; ranges: Array<[number, number]> } | { ok: false; error: string } {
  if (!Array.isArray(rawRanges) || rawRanges.length === 0) {
    return { ok: false, error: `${label} must be a non-empty array of [start, end]` };
  }
  if (rawRanges.length > MAX_RANGES_PER_FILE) {
    return { ok: false, error: `${label} exceeds max ${MAX_RANGES_PER_FILE} ranges` };
  }

  const ranges: Array<[number, number]> = [];
  for (let r = 0; r < rawRanges.length; r++) {
    const pair = rawRanges[r];
    if (
      Array.isArray(pair) &&
      pair.length === 2 &&
      typeof pair[0] === 'number' &&
      typeof pair[1] === 'number' &&
      Number.isFinite(pair[0]) &&
      Number.isFinite(pair[1])
    ) {
      ranges.push([Math.floor(pair[0]), Math.floor(pair[1])]);
      continue;
    }

    if (pair && typeof pair === 'object' && !Array.isArray(pair)) {
      const obj = pair as Record<string, unknown>;
      const s = obj.start ?? obj.startLine;
      const e = obj.end ?? obj.endLine;
      if (typeof s === 'number' && typeof e === 'number' && Number.isFinite(s) && Number.isFinite(e)) {
        ranges.push([Math.floor(s), Math.floor(e)]);
        continue;
      }
    }

    return { ok: false, error: `${label}[${r}] must be [startLine, endLine]` };
  }

  return { ok: true, ranges };
}

function parseSymbolList(
  rawSymbols: unknown,
  label: string,
): { ok: true; symbols: string[] } | { ok: false; error: string } {
  if (!Array.isArray(rawSymbols) || rawSymbols.length === 0) {
    return { ok: false, error: `${label} must be a non-empty array of symbol strings` };
  }
  if (rawSymbols.length > MAX_SYMBOLS_PER_FILE) {
    return { ok: false, error: `${label} exceeds max ${MAX_SYMBOLS_PER_FILE} symbols` };
  }
  const symbols: string[] = [];
  for (let i = 0; i < rawSymbols.length; i++) {
    const raw = rawSymbols[i];
    if (typeof raw !== 'string' || raw.trim().length === 0) {
      return { ok: false, error: `${label}[${i}] must be a non-empty string` };
    }
    symbols.push(raw.trim());
  }
  return { ok: true, symbols };
}

function normalizeRequests(args: Record<string, unknown>): {
  ok: true;
  requests: FileRangeRequest[];
} | {
  ok: false;
  error: string;
} {
  const requests: FileRangeRequest[] = [];

  if (args.files !== undefined) {
    if (!Array.isArray(args.files)) {
      return { ok: false, error: 'files must be an array of { path, ranges?, symbols? }' };
    }
    for (let i = 0; i < args.files.length; i++) {
      const item = args.files[i];
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        return { ok: false, error: `files[${i}] must be an object` };
      }
      const obj = item as Record<string, unknown>;
      if (typeof obj.path !== 'string' || obj.path.trim().length === 0) {
        return { ok: false, error: `files[${i}].path must be a non-empty string` };
      }
      let ranges: Array<[number, number]> = [];
      let symbols: string[] = [];
      if (obj.ranges !== undefined) {
        const parsedRanges = parseRangeList(obj.ranges, `files[${i}].ranges`);
        if (!parsedRanges.ok) {
          return { ok: false, error: parsedRanges.error };
        }
        ranges = parsedRanges.ranges;
      }
      if (obj.symbols !== undefined) {
        const parsedSymbols = parseSymbolList(obj.symbols, `files[${i}].symbols`);
        if (!parsedSymbols.ok) {
          return { ok: false, error: parsedSymbols.error };
        }
        symbols = parsedSymbols.symbols;
      } else if (typeof obj.symbol === 'string' && obj.symbol.trim().length > 0) {
        symbols = [obj.symbol.trim()];
      }
      requests.push({ path: obj.path, ranges, symbols });
    }
  }

  const rawSpecs: unknown[] = [];
  if (typeof args.specs === 'string') {
    rawSpecs.push(args.specs);
  } else if (Array.isArray(args.specs)) {
    rawSpecs.push(...args.specs);
  } else if (args.specs !== undefined) {
    return { ok: false, error: 'specs must be an array of "path:start-end" strings' };
  }
  if (typeof args.spec === 'string') {
    rawSpecs.push(args.spec);
  } else if (args.spec !== undefined) {
    return { ok: false, error: 'spec must be a "path:start-end" string' };
  }

  for (let i = 0; i < rawSpecs.length; i++) {
    const rawSpec = rawSpecs[i];
    if (typeof rawSpec !== 'string') {
      return { ok: false, error: `specs[${i}] must be a string` };
    }
    const parsed = parseSpecString(rawSpec);
    if (!parsed.ok) {
      return { ok: false, error: parsed.error };
    }
    if (parsed.req.ranges.length > MAX_RANGES_PER_FILE) {
      return { ok: false, error: `specs[${i}] exceeds max ${MAX_RANGES_PER_FILE} ranges` };
    }
    requests.push({ ...parsed.req, symbols: [] });
  }

  if (args.path !== undefined) {
    if (typeof args.path !== 'string' || args.path.trim().length === 0) {
      return { ok: false, error: 'path must be a non-empty string' };
    }
    let ranges: Array<[number, number]> = [];
    let symbols: string[] = [];
    if (args.ranges !== undefined) {
      const parsedRanges = parseRangeList(args.ranges, 'ranges');
      if (!parsedRanges.ok) {
        return { ok: false, error: parsedRanges.error };
      }
      ranges = parsedRanges.ranges;
    } else if (args.startLine !== undefined || args.endLine !== undefined) {
      const start = args.startLine ?? 1;
      const end = args.endLine ?? start;
      if (typeof start !== 'number' || typeof end !== 'number' || !Number.isFinite(start) || !Number.isFinite(end)) {
        return { ok: false, error: 'startLine and endLine must be numbers' };
      }
      ranges = [[Math.floor(start), Math.floor(end)]];
    }

    if (args.symbols !== undefined) {
      const parsedSymbols = parseSymbolList(args.symbols, 'symbols');
      if (!parsedSymbols.ok) {
        return { ok: false, error: parsedSymbols.error };
      }
      symbols = parsedSymbols.symbols;
    } else if (args.symbol !== undefined) {
      if (typeof args.symbol !== 'string' || args.symbol.trim().length === 0) {
        return { ok: false, error: 'symbol must be a non-empty string' };
      }
      symbols = [args.symbol.trim()];
    }

    requests.push({ path: args.path, ranges, symbols });
  }

  if (requests.length === 0) {
    return { ok: false, error: 'Provide files, specs/spec, or path (alone for the whole file, or with ranges/symbols/startLine/endLine)' };
  }
  if (requests.length > MAX_FILE_REQUESTS) {
    return { ok: false, error: `Too many file requests (${requests.length}); max is ${MAX_FILE_REQUESTS}` };
  }

  return { ok: true, requests };
}

function extractSymbolBaseName(rawName: string): string {
  // Strip Go receiver prefix like `(r *Router) Serve(...)`
  const withoutReceiver = rawName.replace(/^\([^)]*\)\s+/, '');
  // Strip trailing parameter signature `(a, b)` or `(...)` and generic `<T>`
  const parenIdx = withoutReceiver.indexOf('(');
  const noParams = parenIdx > 0 ? withoutReceiver.slice(0, parenIdx) : withoutReceiver;
  const genericIdx = noParams.indexOf('<');
  const noGenerics = genericIdx > 0 ? noParams.slice(0, genericIdx) : noParams;
  return noGenerics.trim();
}

function indexOutlineSymbols(entries: OutlineEntry[]): IndexedSymbol[] {
  const stack: Array<{ depth: number; name: string }> = [];
  const indexed: IndexedSymbol[] = [];

  for (const entry of entries) {
    while (stack.length > 0 && stack[stack.length - 1]!.depth >= entry.depth) {
      stack.pop();
    }
    const baseName = extractSymbolBaseName(entry.name);
    const parent = stack[stack.length - 1];
    const qualifiedName = parent ? `${parent.name}.${baseName}` : baseName;
    indexed.push({ entry, baseName, qualifiedName });
    stack.push({ depth: entry.depth, name: baseName });
  }
  return indexed;
}

function editDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const dp = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) dp[j] = j;
  for (let i = 1; i <= m; i++) {
    let prev = dp[0]!;
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const temp = dp[j]!;
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      dp[j] = Math.min(dp[j]! + 1, dp[j - 1]! + 1, prev + cost);
      prev = temp;
    }
  }
  return dp[n]!;
}

function findClosestSymbols(query: string, indexed: IndexedSymbol[], limit = 3): IndexedSymbol[] {
  const qLower = query.toLowerCase();
  const scored = indexed.map((sym) => {
    const target = query.includes('.') ? sym.qualifiedName : sym.baseName;
    const tLower = target.toLowerCase();
    const dist = editDistance(qLower, tLower);
    const maxLen = Math.max(qLower.length, tLower.length, 1);
    let score = 1 - dist / maxLen;
    if (tLower === qLower) score += 2;
    else if (tLower.includes(qLower) || qLower.includes(tLower)) score += 0.5;
    return { sym, score };
  });
  scored.sort((a, b) => b.score - a.score || a.sym.entry.startLine - b.sym.entry.startLine);
  return scored.filter((s) => s.score >= 0.25).slice(0, limit).map((s) => s.sym);
}

function formatRangeBlock(
  relPath: string,
  lines: string[],
  rawStart: number,
  rawEnd: number,
  label?: string,
): ReadBlock {
  const totalLines = lines.length;
  const labelSuffix = label ? ` (${label})` : '';
  if (totalLines === 0) {
    return { text: `=== ${relPath}:${rawStart}-${rawEnd}${labelSuffix} ===\n[out of bounds: file is empty (0 lines)]` };
  }

  if (rawEnd < rawStart) {
    return { text: `=== ${relPath}:${rawStart}-${rawEnd}${labelSuffix} ===\n[invalid range: end (${rawEnd}) is less than start (${rawStart})]` };
  }

  const start = Math.max(1, rawStart);
  if (start > totalLines) {
    return { text: `=== ${relPath}:${rawStart}-${rawEnd} (of ${totalLines} lines)${labelSuffix} ===\n[out of bounds: requested start line ${start} > total lines ${totalLines}]` };
  }

  const clampedEnd = Math.min(rawEnd, totalLines);
  const clampedNote = rawEnd > totalLines || rawStart < 1
    ? ` (clamped to ${start}-${clampedEnd} of ${totalLines})`
    : ` (of ${totalLines} lines)`;
  const width = String(clampedEnd).length;

  const formattedLines: string[] = [];
  for (let ln = start; ln <= clampedEnd; ln++) {
    const num = String(ln).padStart(width, ' ');
    formattedLines.push(`${num} | ${lines[ln - 1] ?? ''}`);
  }

  return {
    text: `=== ${relPath}:${start}-${clampedEnd}${clampedNote}${labelSuffix} ===\n${formattedLines.join('\n')}`,
    source: { relPath, firstLine: start, endLine: clampedEnd, lastLineInText: clampedEnd },
  };
}

/**
 * Render a whole file within `budgetChars`. When it does not fit, show the leading lines that do and name the
 * exact range to read next, so a path-only read never fails and never silently drops the rest.
 */
function formatWholeFileBlock(relPath: string, lines: string[], budgetChars: number): ReadBlock | undefined {
  const totalLines = lines.length;
  if (totalLines === 0) return { text: `=== ${relPath} (0 lines) ===\n[empty file]` };
  const sourceShowing = (lastLineInText: number): BlockSource => ({ relPath, firstLine: 1, endLine: totalLines, lastLineInText });

  const width = String(totalLines).length;
  const numbered = lines.map((line, i) => `${String(i + 1).padStart(width, ' ')} | ${line}`);
  const fullHeader = `=== ${relPath}:1-${totalLines} (whole file, ${totalLines} lines) ===`;
  const fullBlock = `${fullHeader}\n${numbered.join('\n')}`;
  if (fullBlock.length <= budgetChars) return { text: fullBlock, source: sourceShowing(totalLines) };

  const hintFor = (next: number): string =>
    `[file continues: lines ${next}-${totalLines} not shown; read next with specs: ["${relPath}:${next}-${totalLines}"]]`;
  const headerFor = (shown: number): string => `=== ${relPath}:1-${shown} (head of ${totalLines} lines) ===`;
  const fixedChars = headerFor(totalLines).length + hintFor(totalLines).length + 2;
  // Too little room for even a clipped first line: the caller lists the file in one shared read-next line.
  if (budgetChars < fixedChars + MIN_CLIPPED_LINE_CHARS) return undefined;
  let shown = 0;
  let bodyChars = 0;
  while (shown < totalLines && fixedChars + bodyChars + numbered[shown]!.length + 1 <= budgetChars) {
    bodyChars += numbered[shown]!.length + 1;
    shown++;
  }
  // A first line longer than the whole budget would otherwise make the hint point back at line 1 forever.
  if (shown === 0) {
    const clipped = clipLongLine(numbered[0]!, Math.max(MIN_CLIPPED_LINE_CHARS, budgetChars - fixedChars));
    return { text: [headerFor(1), clipped, ...(totalLines > 1 ? [hintFor(2)] : [])].join('\n'), source: sourceShowing(1) };
  }
  const body = numbered.slice(0, shown).join('\n');
  return { text: [headerFor(shown), body, hintFor(shown + 1)].join('\n'), source: sourceShowing(shown) };
}

interface BlockSource {
  relPath: string;
  firstLine: number;
  // Last line the request stands for; a whole-file head shows 1-K of N and still stands for N.
  endLine: number;
  // Last numbered line in `text`, which runs consecutively from `firstLine`.
  lastLineInText: number;
}

interface ReadBlock {
  text: string;
  // Absent for error and notice blocks, which have no lines to read again.
  source?: BlockSource;
}

function resumeSpec(block: ReadBlock): string | undefined {
  const source = block.source;
  return source && `${source.relPath}:${source.firstLine}-${source.endLine}`;
}

function fitsBudget(text: string, maxChars: number, maxBytes: number): boolean {
  return text.length <= maxChars && Buffer.byteLength(text, 'utf8') <= maxBytes;
}

/**
 * One closing line naming blocks that were not shown. It lists at most MAX_FILE_REQUESTS specs, the most one
 * batch_read call accepts, so the list can be passed back as is; the rest, and anything the budget cannot list,
 * is counted. Undefined when not even the count fits.
 */
function readNextLine(pending: readonly (string | undefined)[], maxChars: number, maxBytes: number): string | undefined {
  const specs = pending.filter((spec): spec is string => spec !== undefined).slice(0, MAX_FILE_REQUESTS);
  for (let listed = specs.length; listed >= 0; listed--) {
    const notListed = pending.length - listed;
    const list = listed > 0 ? `read next with specs: ${JSON.stringify(specs.slice(0, listed))}` : '';
    const more = notListed > 0
      ? `${listed > 0 ? '; ' : ''}${notListed} more block(s) not shown; narrow the request or raise maxChars`
      : '';
    const line = `[output budget used; ${list}${more}]`;
    if (fitsBudget(line, maxChars, maxBytes)) return line;
  }
  return undefined;
}

/** Shorten one line until it fits both limits; undefined when even the shortest clip does not. */
function clipLineToBudget(line: string, maxChars: number, maxBytes: number): string | undefined {
  for (let limit = maxChars; limit >= MIN_CLIPPED_LINE_CHARS; limit = Math.floor(limit * 0.8)) {
    const clipped = clipLongLine(line, limit);
    if (fitsBudget(clipped, maxChars, maxBytes)) return clipped;
  }
  return undefined;
}

/** Cut a block at a line boundary; undefined when not even its header and one (clipped) line fit. */
function cutBlock(block: ReadBlock, maxChars: number, maxBytes: number): { text: string; nextLine: number } | undefined {
  const source = block.source;
  if (!source) return undefined;
  const lines = block.text.split('\n');
  const header = lines[0]!;
  let kept = 1;
  let keptChars = header.length;
  let keptBytes = Buffer.byteLength(header, 'utf8');
  while (kept < lines.length) {
    const nextChars = keptChars + 1 + lines[kept]!.length;
    const nextBytes = keptBytes + 1 + Buffer.byteLength(lines[kept]!, 'utf8');
    if (nextChars > maxChars || nextBytes > maxBytes) break;
    keptChars = nextChars;
    keptBytes = nextBytes;
    kept++;
  }
  if (kept === 1) {
    // A first line longer than the room: clip it so the next read starts after it instead of at it again.
    const clipped = clipLineToBudget(lines[1]!, maxChars - header.length - 1, maxBytes - keptBytes - 1);
    return clipped === undefined ? undefined : { text: `${header}\n${clipped}`, nextLine: source.firstLine + 1 };
  }
  const numberedLinesKept = Math.min(kept - 1, source.lastLineInText - source.firstLine + 1);
  return { text: lines.slice(0, kept).join('\n'), nextLine: source.firstLine + numberedLinesKept };
}

/**
 * Join blocks within `maxChars` and the UTF-8 byte cap. Blocks that do not fit are never dropped silently: the
 * first is cut at a line boundary, and every block not shown (plus whole files that got no room) is named in a
 * closing read-next line the blocks make room for.
 */
function composeWithinBudget(blocks: readonly ReadBlock[], unreadSpecs: readonly string[], maxChars: number): string {
  const all = blocks.map((b) => b.text).join(BLOCK_SEPARATOR);
  if (unreadSpecs.length === 0 && fitsBudget(all, maxChars, HARD_MAX_BYTES)) return all;

  const shown: string[] = [];
  let usedChars = 0;
  let usedBytes = 0;
  const separatorBefore = (): number => (shown.length > 0 ? BLOCK_SEPARATOR.length : 0);
  // Room left for a closing line after `text` is shown.
  const roomAfter = (text: string): { chars: number; bytes: number } => ({
    chars: maxChars - usedChars - separatorBefore() - text.length - BLOCK_SEPARATOR.length,
    bytes: HARD_MAX_BYTES - usedBytes - separatorBefore() - Buffer.byteLength(text, 'utf8') - BLOCK_SEPARATOR.length,
  });
  const show = (text: string): void => {
    usedChars += separatorBefore() + text.length;
    usedBytes += separatorBefore() + Buffer.byteLength(text, 'utf8');
    shown.push(text);
  };
  const fitsWithClosing = (text: string, rest: readonly (string | undefined)[]): boolean => {
    const room = roomAfter(text);
    if (rest.length === 0) return room.chars + BLOCK_SEPARATOR.length >= 0 && room.bytes + BLOCK_SEPARATOR.length >= 0;
    return readNextLine(rest, room.chars, room.bytes) !== undefined;
  };

  let pending: (string | undefined)[] = [...blocks.map(resumeSpec), ...unreadSpecs];
  for (const block of blocks) {
    const rest = pending.slice(1);
    if (fitsWithClosing(block.text, rest)) {
      show(block.text);
      pending = rest;
      continue;
    }
    // Keep room for the closing line with this block's resume spec at its longest, then cut the block into the rest.
    const source = block.source;
    const longestResume = source && `${source.relPath}:${source.endLine}-${source.endLine}`;
    const closing = readNextLine([longestResume, ...rest], maxChars, HARD_MAX_BYTES) ?? '';
    const room = roomAfter(closing);
    const cut = cutBlock(block, room.chars, room.bytes);
    if (cut && source) {
      show(cut.text);
      // A clipped last line leaves nothing after it to read; listing it again would loop.
      pending = cut.nextLine > source.endLine ? rest : [`${source.relPath}:${cut.nextLine}-${source.endLine}`, ...rest];
    }
    break;
  }

  if (pending.length === 0) return shown.join(BLOCK_SEPARATOR);
  const closing = readNextLine(pending, maxChars - usedChars - separatorBefore(), HARD_MAX_BYTES - usedBytes - separatorBefore());
  return closing === undefined ? shown.join(BLOCK_SEPARATOR) : [...shown, closing].join(BLOCK_SEPARATOR);
}

function resolveSymbolBlock(
  relPath: string,
  lang: string,
  lines: string[],
  indexed: IndexedSymbol[],
  query: string,
): ReadBlock {
  const matches = indexed.filter((s) => s.baseName === query || s.qualifiedName === query);

  if (matches.length === 1) {
    const hit = matches[0]!;
    return formatRangeBlock(
      relPath,
      lines,
      hit.entry.startLine,
      hit.entry.endLine,
      `${hit.entry.kind} ${hit.qualifiedName}`,
    );
  }

  if (matches.length > 1) {
    const candidates = matches
      .map((m) => `${m.entry.kind} ${m.qualifiedName} [${m.entry.startLine}-${m.entry.endLine}]`)
      .join(', ');
    return { text: `=== ${relPath} (symbol: ${query}) ===\n[ambiguous symbol "${query}": ${matches.length} matches — ${candidates}; specify qualified name (e.g. "Class.method") or explicit ranges]` };
  }

  if (indexed.length === 0) {
    return { text: `=== ${relPath} (symbol: ${query}) ===\n[symbol "${query}" not found (no symbols detected in ${lang})]` };
  }

  const suggestions = findClosestSymbols(query, indexed);
  const hint = suggestions.length > 0
    ? `; closest: ${suggestions.map((s) => `${s.qualifiedName} [${s.entry.startLine}-${s.entry.endLine}]`).join(', ')}`
    : '';
  return { text: `=== ${relPath} (symbol: ${query}) ===\n[symbol "${query}" not found in ${relPath}${hint}]` };
}

export const readRangesTool: McpToolDefinition = {
  name: 'batch_read',
  description:
    'Read targeted 1-based line ranges or named symbols across multiple files in one call using structured `files`, shorthand `specs` ("path:1-20,50-80"), or `path` + `symbols`/`ranges`. A `path` alone reads the whole file (head + next range if over budget).',
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  inputSchema: {
    type: 'object',
    properties: {
      cwd: { type: 'string', description: 'Optional workspace-relative or workspace-contained directory' },
      files: {
        type: 'array',
        maxItems: MAX_FILE_REQUESTS,
        items: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative path' },
            ranges: {
              type: 'array',
              minItems: 1,
              maxItems: MAX_RANGES_PER_FILE,
              items: {
                type: 'array',
                minItems: 2,
                maxItems: 2,
                items: { type: 'number' },
              },
            },
            symbols: {
              type: 'array',
              minItems: 1,
              maxItems: MAX_SYMBOLS_PER_FILE,
              items: { type: 'string' },
              description: 'Optional symbol names (e.g. "foo" or "Class.method") resolved via batch_outline parser',
            },
          },
          required: ['path'],
        },
      },
      specs: {
        type: 'array',
        maxItems: MAX_FILE_REQUESTS,
        items: { type: 'string' },
        description: 'Shorthand specs such as "src/a.ts:1-20,50-80"',
      },
      spec: { type: 'string', description: 'Single spec shorthand such as "src/a.ts:1-20"' },
      path: { type: 'string', description: 'Relative path shorthand (with ranges/symbols/startLine)' },
      ranges: {
        type: 'array',
        items: {
          type: 'array',
          minItems: 2,
          maxItems: 2,
          items: { type: 'number' },
        },
      },
      symbols: {
        type: 'array',
        items: { type: 'string' },
        description: 'Single-file symbol list shorthand (pair with path)',
      },
      symbol: { type: 'string', description: 'Single symbol name shorthand (pair with path)' },
      startLine: { type: 'number' },
      endLine: { type: 'number' },
      maxChars: { type: 'number', description: 'Optional character budget (200..32000, default 8000)' },
    },
  },

  async handler(
    args: Record<string, unknown>,
    defaultCwd: string,
    context?: ToolHandlerContext,
  ): Promise<ToolCallResult> {
    const normalized = normalizeRequests(args);
    if (!normalized.ok) {
      return { content: [{ type: 'text', text: normalized.error }], isError: true };
    }

    const rootRes = resolveRootCwd(args.cwd, defaultCwd, {
      multiWorkspace: context?.multiWorkspace,
      candidatePaths: normalized.requests.map((r) => r.path),
    });
    if (!rootRes.ok) {
      return { content: [{ type: 'text', text: rootRes.error }], isError: true };
    }
    const targetCwd = rootRes.cwd;

    const maxChars = clampMaxChars(typeof args.maxChars === 'number' ? args.maxChars : undefined);
    let hasSafetyError = false;
    const blocks: ReadBlock[] = [];
    const unreadSpecs: string[] = [];
    const usedChars = (): number => blocks.reduce((sum, b) => sum + b.text.length + BLOCK_SEPARATOR.length, 0);

    for (const req of normalized.requests) {
      const safePath = resolveSafePath(targetCwd, req.path);
      if (!safePath.ok) {
        hasSafetyError = true;
        blocks.push({ text: `=== ${req.path} ===\n[error] ${safePath.error}` });
        continue;
      }

      const absPath = safePath.resolved;
      const relPath = safePath.relative;

      if (!fs.existsSync(absPath)) {
        blocks.push({ text: `=== ${relPath} ===\n[error] File not found` });
        continue;
      }

      const stat = fs.statSync(absPath);
      if (!stat.isFile()) {
        blocks.push({ text: `=== ${relPath} ===\n[error] Not a regular file` });
        continue;
      }

      if (stat.size > MAX_READ_FILE_BYTES) {
        blocks.push({ text: `=== ${relPath} ===\n[error] File exceeds ${MAX_READ_FILE_BYTES} bytes` });
        continue;
      }

      const buf = fs.readFileSync(absPath);
      if (isBinaryBuffer(buf)) {
        blocks.push({ text: `=== ${relPath} ===\n[binary file skipped (${stat.size} bytes)]` });
        continue;
      }

      const text = buf.toString('utf8');
      const lines = buf.length === 0 ? [] : text.split(/\r?\n/);

      if (req.symbols.length > 0) {
        const parsedOutline = parseFileOutline(absPath, text, lines);
        const indexed = indexOutlineSymbols(parsedOutline.entries);
        for (const sym of req.symbols) {
          blocks.push(resolveSymbolBlock(relPath, parsedOutline.lang, lines, indexed, sym));
        }
      }

      for (const [start, end] of req.ranges) {
        blocks.push(formatRangeBlock(relPath, lines, start, end));
      }

      if (isWholeFileRequest(req)) {
        const isLastRequest = req === normalized.requests[normalized.requests.length - 1];
        const reserve = isLastRequest ? 0 : WHOLE_FILE_RESERVE_CHARS;
        const block = formatWholeFileBlock(relPath, lines, maxChars - usedChars() - reserve);
        if (block === undefined) {
          unreadSpecs.push(`${relPath}:1-${lines.length}`);
        } else {
          blocks.push(block);
        }
      }
    }

    return {
      content: [{ type: 'text', text: composeWithinBudget(blocks, unreadSpecs, maxChars) }],
      ...(hasSafetyError ? { isError: true } : {}),
    };
  },
};
