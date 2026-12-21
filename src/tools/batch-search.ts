import fs from 'node:fs';
import path from 'node:path';
import { capOutput, clampMaxChars, HARD_MAX_BYTES } from '../core/budget.js';
import {
  parseFileOutline,
  qualifyOutlineEntries,
  type IndexedOutlineSymbol,
} from './outline.js';
import { isBinaryBuffer, walkFiles, type WalkFileEntry } from '../core/fs-utils.js';
import { execArgs } from '../core/process.js';
import { resolveRootCwd, resolveSafePath, validateReadOnlyGitArgs } from '../core/safety.js';
import type { McpToolDefinition, ToolCallResult, ToolHandlerContext } from '../mcp/server.js';

type QueryType = 'text' | 'regex' | 'glob' | 'fuzzy' | 'git';
type OutputMode = 'content' | 'files_with_matches' | 'count' | 'symbols';
type SortBy = 'path' | 'mtime';

interface SearchQueryInput {
  type: QueryType;
  pattern: string;
  path?: string;
  glob?: string;
  caseSensitive?: boolean;
  multiline?: boolean;
  outputMode?: OutputMode;
  contextLines?: number;
  maxResults?: number;
  sortBy?: SortBy;
  timeoutSec?: number;
}

interface SearchFileItem extends WalkFileEntry {
  relFromSearchRoot: string;
}

interface MatchLocation {
  path: string;
  line: number;
}

interface TextSearchResult {
  lines: string[];
  matches: MatchLocation[];
  incomplete: boolean;
  error?: string;
}

const VALID_QUERY_TYPES = new Set<QueryType>(['text', 'regex', 'glob', 'fuzzy', 'git']);
const VALID_OUTPUT_MODES = new Set<OutputMode>(['content', 'files_with_matches', 'count', 'symbols']);
const VALID_SORT_BY = new Set<SortBy>(['path', 'mtime']);
const MAX_QUERIES = 20;
const DEFAULT_MAX_RESULTS = 40;
const MAX_ALLOWED_RESULTS = 200;
const MAX_CONTEXT_LINES = 10;
export const DEFAULT_GIT_TIMEOUT_MS = 30_000;
const MIN_GIT_TIMEOUT_MS = 1_000;
const MAX_GIT_TIMEOUT_MS = 120_000;
const MAX_SEARCH_FILE_BYTES = 8 * 1024 * 1024;
const MAX_DISPLAY_LINE_CHARS = 500;

let rgAvailablePromise: Promise<boolean> | null = null;

function checkRgAvailable(cwd: string): Promise<boolean> {
  if (!rgAvailablePromise) {
    rgAvailablePromise = execArgs('rg', ['--version'], { cwd, timeoutMs: 2000 })
      .then((res) => !res.timedOut && res.exitCode === 0)
      .catch(() => false);
  }
  return rgAvailablePromise;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(Math.max(Math.floor(value), min), max);
}

function truncateLine(line: string): string {
  if (line.length <= MAX_DISPLAY_LINE_CHARS) return line;
  return `${line.slice(0, MAX_DISPLAY_LINE_CHARS)}... [truncated]`;
}

/**
 * Expand brace expressions like `*.{ts,tsx}` or `src/{a,{b,c}}.ts`.
 */
function expandBraces(pattern: string): string[] {
  let depth = 0;
  let openIdx = -1;
  let closeIdx = -1;
  const commaIndices: number[] = [];

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) openIdx = i;
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0 && openIdx !== -1) {
        closeIdx = i;
        break;
      }
    } else if (ch === ',' && depth === 1 && openIdx !== -1) {
      commaIndices.push(i);
    }
  }

  if (openIdx === -1 || closeIdx === -1) {
    return [pattern];
  }

  const prefix = pattern.slice(0, openIdx);
  const suffix = pattern.slice(closeIdx + 1);
  const parts: string[] = [];
  let start = openIdx + 1;

  for (const commaIdx of commaIndices) {
    parts.push(pattern.slice(start, commaIdx));
    start = commaIdx + 1;
  }
  parts.push(pattern.slice(start, closeIdx));

  const expanded: string[] = [];
  for (const part of parts) {
    for (const sub of expandBraces(`${prefix}${part}${suffix}`)) {
      expanded.push(sub);
    }
  }
  return expanded;
}

function globBranchToRegExpSource(branch: string, matchBasenameIfNoSlash: boolean): string {
  let normalized = branch.replace(/\\/g, '/');
  if (normalized.startsWith('./')) {
    normalized = normalized.slice(2);
  }
  if (matchBasenameIfNoSlash && !normalized.includes('/')) {
    normalized = `**/${normalized}`;
  }

  let regexSrc = '^';
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i]!;
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          regexSrc += '(?:.*/)?';
          i += 3;
          continue;
        }
        regexSrc += '.*';
        i += 2;
        continue;
      }
      regexSrc += '[^/]*';
      i++;
      continue;
    }

    if (ch === '?') {
      regexSrc += '[^/]';
      i++;
      continue;
    }

    if (ch === '[') {
      const closeBracket = normalized.indexOf(']', i + 1);
      if (closeBracket !== -1) {
        let body = normalized.slice(i + 1, closeBracket);
        if (body.startsWith('!')) {
          body = `^${body.slice(1)}`;
        }
        regexSrc += `[${body}]`;
        i = closeBracket + 1;
        continue;
      }
    }

    regexSrc += escapeRegExp(ch);
    i++;
  }

  regexSrc += '$';
  return regexSrc;
}

function compileGlobMatcher(
  pattern: string,
  matchBasenameIfNoSlash: boolean,
  caseSensitive = true,
): (relPath: string) => boolean {
  const branches = expandBraces(pattern.trim()).filter(Boolean);
  const flags = caseSensitive ? '' : 'i';
  const regexes = branches.map((b) => new RegExp(globBranchToRegExpSource(b, matchBasenameIfNoSlash), flags));
  return (relPath: string): boolean => {
    const normalized = relPath.replace(/\\/g, '/');
    return regexes.some((re) => re.test(normalized));
  };
}

function collectCandidateFiles(targetCwd: string, targetPath: string): SearchFileItem[] {
  const stat = fs.statSync(targetPath);
  if (stat.isFile()) {
    const relCwd = path.relative(targetCwd, targetPath).split(path.sep).join('/') || path.basename(targetPath);
    return [{
      absPath: targetPath,
      relPath: relCwd,
      relFromSearchRoot: path.basename(targetPath),
      mtimeMs: stat.mtimeMs,
      size: stat.size,
    }];
  }

  if (!stat.isDirectory()) return [];

  return walkFiles(targetPath).map((entry) => ({
    ...entry,
    relFromSearchRoot: entry.relPath,
    relPath: path.relative(targetCwd, entry.absPath).split(path.sep).join('/'),
  }));
}

function sortFiles(files: SearchFileItem[], sortBy: SortBy): SearchFileItem[] {
  const copy = [...files];
  if (sortBy === 'mtime') {
    copy.sort((a, b) => b.mtimeMs - a.mtimeMs || a.relPath.localeCompare(b.relPath));
    return copy;
  }
  copy.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  return copy;
}

function computeLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      starts.push(i + 1);
    }
  }
  return starts;
}

function offsetToLineNumber(lineStarts: number[], offset: number): number {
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

function findMatchingLinesInText(
  text: string,
  lines: string[],
  type: 'text' | 'regex',
  pattern: string,
  caseSensitive: boolean,
  multiline: boolean,
): number[] {
  if (multiline) {
    const src = type === 'text' ? escapeRegExp(pattern) : pattern;
    const flags = `${caseSensitive ? '' : 'i'}msg`;
    const re = new RegExp(src, flags);
    const lineStarts = computeLineStarts(text);
    const matchedLines = new Set<number>();
    let match: RegExpExecArray | null;
    while ((match = re.exec(text)) !== null) {
      matchedLines.add(offsetToLineNumber(lineStarts, match.index));
      if (match[0].length === 0) {
        re.lastIndex++;
      }
    }
    return [...matchedLines].sort((a, b) => a - b);
  }

  const matched: number[] = [];
  if (type === 'text') {
    const needle = caseSensitive ? pattern : pattern.toLowerCase();
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const haystack = caseSensitive ? line : line.toLowerCase();
      if (haystack.includes(needle)) {
        matched.push(i + 1);
      }
    }
    return matched;
  }

  const re = new RegExp(pattern, caseSensitive ? '' : 'i');
  for (let i = 0; i < lines.length; i++) {
    if (re.test(lines[i]!)) {
      matched.push(i + 1);
    }
  }
  return matched;
}

function formatMatchesWithContext(
  relPath: string,
  lines: string[],
  matchedLineNums: number[],
  contextLines: number,
): string[] {
  if (contextLines === 0) {
    return matchedLineNums.map((ln) => `${relPath}:${ln}: ${truncateLine(lines[ln - 1] ?? '')}`);
  }

  const matchSet = new Set(matchedLineNums);
  const ranges: Array<[number, number]> = [];
  for (const ln of matchedLineNums) {
    const start = Math.max(1, ln - contextLines);
    const end = Math.min(lines.length, ln + contextLines);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev[1] + 1) {
      prev[1] = Math.max(prev[1], end);
    } else {
      ranges.push([start, end]);
    }
  }

  const out: string[] = [];
  for (let r = 0; r < ranges.length; r++) {
    if (r > 0) out.push('--');
    const [start, end] = ranges[r]!;
    for (let ln = start; ln <= end; ln++) {
      const sep = matchSet.has(ln) ? ':' : '-';
      out.push(`${relPath}${sep}${ln}${sep} ${truncateLine(lines[ln - 1] ?? '')}`);
    }
  }
  return out;
}

function runPureNodeTextSearch(
  targetCwd: string,
  targetPath: string,
  query: SearchQueryInput,
): TextSearchResult {
  const type = query.type as 'text' | 'regex';
  const caseSensitive = query.caseSensitive ?? true;
  const multiline = query.multiline ?? false;
  const outputMode = query.outputMode ?? 'content';
  const contextLines = clampInt(query.contextLines, 0, 0, MAX_CONTEXT_LINES);
  const maxResults = clampInt(query.maxResults, DEFAULT_MAX_RESULTS, 1, MAX_ALLOWED_RESULTS);
  const sortBy = query.sortBy ?? 'path';

  let files = collectCandidateFiles(targetCwd, targetPath);
  if (query.glob) {
    let globMatcher: (relPath: string) => boolean;
    try {
      globMatcher = compileGlobMatcher(query.glob, true);
    } catch (err) {
      return { lines: [], matches: [], incomplete: false, error: (err as Error).message };
    }
    files = files.filter((f) => globMatcher(f.relFromSearchRoot));
  }
  files = sortFiles(files, sortBy);

  const outputLines: string[] = [];
  const matches: MatchLocation[] = [];
  let totalCount = 0;
  let incomplete = false;

  for (const file of files) {
    if (totalCount >= maxResults && outputMode !== 'symbols') break;
    if (file.size > MAX_SEARCH_FILE_BYTES) continue;

    let buf: Buffer;
    try {
      buf = fs.readFileSync(file.absPath);
    } catch {
      continue;
    }
    if (isBinaryBuffer(buf)) continue;

    const text = buf.toString('utf8');
    const lines = text.split(/\r?\n/);
    const matchedLineNums = findMatchingLinesInText(
      text,
      lines,
      type,
      query.pattern,
      caseSensitive,
      multiline,
    );
    if (matchedLineNums.length === 0) continue;

    if (outputMode === 'files_with_matches') {
      outputLines.push(file.relPath);
      totalCount++;
      continue;
    }

    if (outputMode === 'count') {
      outputLines.push(`${file.relPath}:${matchedLineNums.length}`);
      totalCount++;
      continue;
    }

    const remaining = maxResults - totalCount;
    const cappedMatches = matchedLineNums.slice(0, remaining);
    matches.push(...cappedMatches.map((line) => ({ path: file.relPath, line })));
    if (matchedLineNums.length > remaining) incomplete = true;
    if (outputMode !== 'symbols') {
      outputLines.push(...formatMatchesWithContext(file.relPath, lines, cappedMatches, contextLines));
    }
    totalCount += cappedMatches.length;
    if (incomplete) break;
  }

  return { lines: outputLines, matches, incomplete };
}

async function tryRgSearch(
  targetCwd: string,
  targetRelPath: string,
  query: SearchQueryInput,
): Promise<{ usedRg: boolean; lines: string[]; matches: MatchLocation[]; incomplete: boolean }> {
  const multiline = query.multiline ?? false;
  const sortBy = query.sortBy ?? 'path';
  const contextLines = clampInt(query.contextLines, 0, 0, MAX_CONTEXT_LINES);
  const outputMode = query.outputMode ?? 'content';
  const maxResults = clampInt(query.maxResults, DEFAULT_MAX_RESULTS, 1, MAX_ALLOWED_RESULTS);
  const caseSensitive = query.caseSensitive ?? true;

  // Use pure-Node when mtime sort or multiline is requested so behavior stays identical.
  if (multiline || sortBy === 'mtime') {
    return { usedRg: false, lines: [], matches: [], incomplete: false };
  }

  const hasRg = await checkRgAvailable(targetCwd);
  if (!hasRg) {
    return { usedRg: false, lines: [], matches: [], incomplete: false };
  }

  // rg prints Windows paths with `\`; --path-separator fixes only the path so code content keeps its backslashes.
  const rgArgs = ['--no-heading', '--color', 'never', '--path-separator', '/', '--sort', 'path'];
  if (query.type === 'text') rgArgs.push('-F');
  if (!caseSensitive) rgArgs.push('-i');
  if (query.glob) rgArgs.push('-g', query.glob);

  const includeContext = contextLines > 0 && outputMode !== 'symbols';
  if (outputMode === 'files_with_matches') {
    rgArgs.push('-l');
  } else if (outputMode === 'count') {
    rgArgs.push('-c');
  } else {
    // --null ends each path with NUL, so a ':' or '-' in a file name is never read as the line separator.
    rgArgs.push('-n', '-H', '--null');
    if (includeContext) {
      rgArgs.push('-C', String(contextLines));
    }
  }

  const rgTarget = targetRelPath === '.' || targetRelPath.startsWith('./')
    ? targetRelPath
    : `./${targetRelPath}`;
  rgArgs.push('--', query.pattern, rgTarget);

  const res = await execArgs('rg', rgArgs, { cwd: targetCwd, timeoutMs: 10000 });
  if (res.timedOut || res.exitCode === 2 || (res.exitCode !== 0 && res.exitCode !== 1)) {
    return { usedRg: false, lines: [], matches: [], incomplete: false };
  }

  if (outputMode === 'files_with_matches' || outputMode === 'count') {
    const rawLines = res.stdout.split(/\r?\n/).map((line) => line.replace(/^\.\//, '')).filter(Boolean);
    return { usedRg: true, lines: rawLines.slice(0, maxResults), matches: [], incomplete: res.truncated || rawLines.length > maxResults };
  }

  // A path may itself contain newlines; only the NUL identifies where its line ends.
  const rawLines: string[] = [];
  let position = 0;
  while (position < res.stdout.length) {
    if (
      includeContext
      && position > 0
      && (res.stdout.startsWith('--\n', position) || res.stdout.startsWith('--\r\n', position))
    ) {
      rawLines.push('--');
      position += res.stdout.startsWith('--\r\n', position) ? 4 : 3;
      continue;
    }
    const nul = res.stdout.indexOf('\0', position);
    if (nul < 0) break;
    const newline = res.stdout.indexOf('\n', nul + 1);
    const end = newline < 0 ? res.stdout.length : newline;
    rawLines.push(res.stdout.slice(position, end).replace(/\r$/, '').replace(/^\.\//, ''));
    position = newline < 0 ? res.stdout.length : newline + 1;
  }
  const partialLastLine = res.truncated && !res.stdout.endsWith('\n');
  const capped: string[] = [];
  const pendingContext: string[] = [];
  const matches: MatchLocation[] = [];
  let lastMatch: MatchLocation | null = null;
  let incomplete = res.truncated;

  for (const [index, line] of rawLines.entries()) {
    if (line === '--') {
      if (matches.length >= maxResults) break;
      if (outputMode !== 'symbols') pendingContext.push('--');
      continue;
    }

    const nul = line.indexOf('\0');
    const parsed = nul >= 0 ? RG_LINE_AFTER_PATH_RE.exec(line.slice(nul + 1)) : null;
    const formatted = formatRgContentLine(line);
    const matchPath = nul >= 0 ? line.slice(0, nul) : '';
    const lineNum = parsed ? Number(parsed[1]) : 0;

    if (formatted.isMatch) {
      if (matches.length >= maxResults) {
        incomplete = true;
        if (
          outputMode !== 'symbols'
          && includeContext
          && lastMatch
          && matchPath === lastMatch.path
          && lineNum <= lastMatch.line + contextLines
          && parsed
        ) {
          capped.push(`${matchPath}-${lineNum}- ${truncateLine(parsed[3] ?? '')}`);
          continue;
        }
        break;
      }

      if (outputMode !== 'symbols') {
        if (pendingContext.length > 0) {
          capped.push(...pendingContext);
          pendingContext.length = 0;
        }
        capped.push(formatted.text);
      }
      if (parsed && !(partialLastLine && index === rawLines.length - 1)) {
        const loc = { path: matchPath, line: lineNum };
        matches.push(loc);
        lastMatch = loc;
      }
      continue;
    }

    if (outputMode === 'symbols') continue;

    const isPostContextOfLast =
      includeContext
      && lastMatch !== null
      && matchPath === lastMatch.path
      && lineNum > lastMatch.line
      && lineNum <= lastMatch.line + contextLines;
    if (isPostContextOfLast) {
      capped.push(formatted.text);
      continue;
    }
    if (matches.length >= maxResults) break;
    pendingContext.push(formatted.text);
  }
  return { usedRg: true, lines: capped, matches, incomplete };
}

const MAX_SYMBOL_FILES = 10;
const MAX_SYMBOL_ITEMS = 30;
const MAX_HINT_CHARS = 1500;
const MAX_SYMBOL_FILE_BYTES = 4 * 1024 * 1024;
const INCOMPLETE_SYMBOLS = '[incomplete: search or symbol results were limited]';
const CALLABLE_KIND_RE = /^(function|method(?: \(.*\))?|func|fn|def|async def)$/;

function readSymbolRanges(cwd: string, relPath: string): IndexedOutlineSymbol[] | null {
  // batch_read trims specs and parses them line-by-line; such paths cannot round-trip safely.
  if (!relPath || relPath !== relPath.trim() || /[\r\n\0\u2028\u2029]/.test(relPath)) return null;
  const safe = resolveSafePath(cwd, relPath);
  if (!safe.ok) return null;
  let fd: number | undefined;
  try {
    const beforeOpen = fs.statSync(safe.resolved);
    if (!beforeOpen.isFile() || beforeOpen.size > MAX_SYMBOL_FILE_BYTES) return null;
    fd = fs.openSync(safe.resolved, 'r');
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_SYMBOL_FILE_BYTES) return null;
    const buffer = fs.readFileSync(fd);
    if (buffer.length > MAX_SYMBOL_FILE_BYTES || isBinaryBuffer(buffer)) return null;
    const text = buffer.toString('utf8');
    return qualifyOutlineEntries(parseFileOutline(relPath, text, text.split(/\r?\n/)).entries);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function hasBarrierForMatch(ranges: IndexedOutlineSymbol[], best: IndexedOutlineSymbol, matchLine: number): boolean {
  return ranges.some(({ entry }) => {
    if (entry.kind === 'ambiguous') {
      return [matchLine, best.entry.startLine, best.entry.endLine].some(
        (line) => entry.startLine <= line && entry.endLine >= line,
      );
    }
    return entry.kind === 'anonymous'
      && entry.startLine <= matchLine && entry.endLine >= matchLine
      && entry.startLine >= best.entry.startLine && entry.endLine <= best.entry.endLine;
  });
}

function groupSymbolLocations(
  cwd: string,
  matches: MatchLocation[],
  cache: Map<string, IndexedOutlineSymbol[] | null>,
  includeUnclassified: boolean,
): { lines: string[]; incomplete: boolean } {
  const groups = new Map<string, { label: string; lines: Set<number> }>();
  let incomplete = false;
  for (const match of matches) {
    if (!match.path || match.path !== match.path.trim() || /[\r\n\0\u2028\u2029]/.test(match.path)) {
      incomplete = true;
      continue;
    }
    if (!cache.has(match.path)) {
      if (cache.size >= MAX_SYMBOL_FILES) {
        incomplete = true;
        continue;
      }
      cache.set(match.path, readSymbolRanges(cwd, match.path));
    }
    const ranges = cache.get(match.path) ?? [];
    const candidates = ranges
      .filter(({ entry }) => entry.startLine <= match.line && entry.endLine >= match.line && CALLABLE_KIND_RE.test(entry.kind))
      .sort((a, b) => (a.entry.endLine - a.entry.startLine) - (b.entry.endLine - b.entry.startLine));
    const best = candidates[0];
    const hasTiedRange = best !== undefined && candidates.some(
      (item, index) => index > 0 && item.entry.startLine === best.entry.startLine && item.entry.endLine === best.entry.endLine,
    );
    const isResolved = best !== undefined && best.qualifiedName.length > 0 && !hasTiedRange && !hasBarrierForMatch(ranges, best, match.line);
    if (!isResolved && !includeUnclassified) continue;

    const label = isResolved
      ? `${match.path}:${best.entry.startLine}-${best.entry.endLine} ${best.qualifiedName}`
      : `${match.path}:${match.line} [unclassified]`;
    let group = groups.get(label);
    if (!group) {
      group = { label, lines: new Set<number>() };
      groups.set(label, group);
    }
    group.lines.add(match.line);
  }
  return {
    lines: [...groups.values()].map((group) => group.label.includes(' [unclassified]')
      ? group.label
      : `${group.label} <- ${[...group.lines].sort((a, b) => a - b).join(',')}`),
    incomplete,
  };
}

const RG_LINE_AFTER_PATH_RE = /^(\d+)([:-])([\s\S]*)$/;

/**
 * Render one `rg -n --null` line exactly like the built-in search (`path:12: text`, context `path-11- text`), so
 * results read the same whether or not rg is installed. Group separators (`--`) pass through unchanged.
 */
function formatRgContentLine(line: string): { text: string; isMatch: boolean } {
  const nul = line.indexOf('\0');
  const parsed = nul === -1 ? null : RG_LINE_AFTER_PATH_RE.exec(line.slice(nul + 1));
  if (!parsed) return { text: truncateLine(line.replace(/\0/g, ':')), isMatch: false };
  const [, lineNumber, separator, content] = parsed;
  return {
    text: `${line.slice(0, nul)}${separator}${lineNumber}${separator} ${truncateLine(content ?? '')}`,
    isMatch: separator === ':',
  };
}

function runGlobSearch(
  targetCwd: string,
  targetPath: string,
  query: SearchQueryInput,
): string[] {
  const maxResults = clampInt(query.maxResults, DEFAULT_MAX_RESULTS, 1, MAX_ALLOWED_RESULTS);
  const sortBy = query.sortBy ?? 'path';
  const matcher = compileGlobMatcher(query.pattern, false, query.caseSensitive ?? true);

  const files = sortFiles(collectCandidateFiles(targetCwd, targetPath), sortBy);
  const matches: string[] = [];
  for (const file of files) {
    if (matcher(file.relFromSearchRoot)) {
      matches.push(file.relPath);
      if (matches.length >= maxResults) break;
    }
  }
  return matches;
}

function isWordBoundary(target: string, idx: number): boolean {
  if (idx === 0) return true;
  const prev = target[idx - 1]!;
  const curr = target[idx]!;
  if (prev === '/' || prev === '-' || prev === '_' || prev === '.') return true;
  return prev >= 'a' && prev <= 'z' && curr >= 'A' && curr <= 'Z';
}

function scoreFuzzyPath(query: string, relPath: string, caseSensitive: boolean): number | null {
  const needle = caseSensitive ? query.trim() : query.trim().toLowerCase();
  if (!needle) return null;
  const hay = caseSensitive ? relPath : relPath.toLowerCase();

  const slashIdx = relPath.lastIndexOf('/');
  const baseStart = slashIdx + 1;
  const baseOrig = relPath.slice(baseStart);
  const baseCompare = caseSensitive ? baseOrig : baseOrig.toLowerCase();

  // Subsequence scan on full relPath
  let qi = 0;
  let score = 0;
  let lastMatchIdx = -2;
  for (let i = 0; i < hay.length && qi < needle.length; i++) {
    if (hay[i] !== needle[qi]) continue;
    let charScore = 1;
    if (i >= baseStart) charScore += 6;
    if (i === lastMatchIdx + 1) charScore += 8;
    else if (lastMatchIdx >= 0) charScore -= Math.min(3, (i - lastMatchIdx - 1) * 0.25);
    if (isWordBoundary(relPath, i)) charScore += 6;
    score += charScore;
    lastMatchIdx = i;
    qi++;
  }

  if (qi < needle.length) return null;

  // Strong basename priority bonuses
  if (baseCompare === needle) score += 100;
  else if (baseCompare.startsWith(needle)) score += 50;
  else if (baseCompare.includes(needle)) score += 25;

  // Prefer shorter paths on ties
  score -= relPath.length * 0.05;
  return score;
}

function runFuzzyPathSearch(
  targetCwd: string,
  targetPath: string,
  query: SearchQueryInput,
): string[] {
  const maxResults = clampInt(query.maxResults, DEFAULT_MAX_RESULTS, 1, MAX_ALLOWED_RESULTS);
  const caseSensitive = query.caseSensitive ?? false;

  let files = collectCandidateFiles(targetCwd, targetPath);
  if (query.glob) {
    const globMatcher = compileGlobMatcher(query.glob, true, true);
    files = files.filter((f) => globMatcher(f.relFromSearchRoot));
  }

  const scored: Array<{ file: SearchFileItem; score: number }> = [];
  for (const file of files) {
    const score = scoreFuzzyPath(query.pattern, file.relPath, caseSensitive);
    if (score !== null) {
      scored.push({ file, score });
    }
  }

  scored.sort((a, b) =>
    b.score - a.score
    || a.file.relPath.length - b.file.relPath.length
    || a.file.relPath.localeCompare(b.file.relPath));

  const limited = scored.slice(0, maxResults).map((s) => s.file.relPath);
  if (scored.length > maxResults) {
    limited.push(`... (+${scored.length - maxResults} more matches)`);
  }
  return limited;
}

// A repo's own .git/config (cloned or edited) can name programs git runs during read-only commands:
// fsmonitor on status/diff, external diff and textconv drivers on diff/log/show/blame, signature verifiers on
// log --show-signature and tag -v, clean/smudge filters on diff/blame. Command-line settings win over repo
// config, so pin them to safe values. --no-optional-locks keeps status from rewriting .git/index.
const SAFE_GIT_CONFIG = [
  '--no-optional-locks',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'log.showSignature=false',
  '-c', 'gpg.program=gpg',
  '-c', 'gpg.ssh.program=ssh-keygen',
  '-c', 'gpg.x509.program=gpgsm',
];
const NO_DIFF_DRIVER_FLAGS: Record<string, readonly string[]> = {
  diff: ['--no-ext-diff', '--no-textconv'],
  log: ['--no-ext-diff', '--no-textconv'],
  show: ['--no-ext-diff', '--no-textconv'],
  blame: ['--no-textconv'],
};
// `stash list|show` accept diff options after their own subcommand word.
const STASH_DIFF_DRIVER_FLAGS = ['--no-ext-diff', '--no-textconv'];
// Partial clones would otherwise fetch missing objects, running transport programs from config.
const SAFE_GIT_ENV = { GIT_NO_LAZY_FETCH: '1' };

const FILTER_DRIVER_KEYS = ['clean', 'smudge', 'process'];

// `git config --get-regexp` exits 1 when no key matches.
const CONFIG_NO_MATCH_EXIT_CODE = 1;

/**
 * `-c` overrides that blank every filter driver configured in any scope (driver names are config-defined).
 * Fails closed: a partial list would leave some drivers enabled, so an unreadable config refuses the query.
 */
async function disabledFilterDriverConfig(gitCwd: string): Promise<{ ok: true; overrides: string[] } | { ok: false; error: string }> {
  const res = await execArgs('git', ['config', '--get-regexp', '^filter\\.'], { cwd: gitCwd, timeoutMs: 5000, env: SAFE_GIT_ENV });
  if (res.failedToStart || res.timedOut || res.truncated) {
    return { ok: false, error: 'Refusing git query: could not read the repo filter-driver config in full' };
  }
  if (res.exitCode === CONFIG_NO_MATCH_EXIT_CODE) return { ok: true, overrides: [] };
  if (res.exitCode !== 0) {
    return { ok: false, error: `Refusing git query: reading the repo filter-driver config failed: ${res.stderr.trim() || `exit ${res.exitCode}`}` };
  }
  const names = new Set(
    res.stdout
      .split(/\r?\n/)
      .map((line) => line.split(/\s/, 1)[0] ?? '')
      .filter((key) => key.startsWith('filter.') && key.lastIndexOf('.') > 'filter.'.length)
      .map((key) => key.slice('filter.'.length, key.lastIndexOf('.'))),
  );
  const overrides = [...names].flatMap((name) => [
    ...FILTER_DRIVER_KEYS.flatMap((key) => ['-c', `filter.${name}.${key}=`]),
    '-c', `filter.${name}.required=false`,
  ]);
  return { ok: true, overrides };
}

function withRepoConfigProgramsDisabled(args: readonly string[], filterOverrides: readonly string[]): string[] {
  const [subcommand, ...rest] = args;
  const pinned = [...SAFE_GIT_CONFIG, ...filterOverrides];
  if (subcommand === undefined) return pinned;
  if (subcommand === 'stash') {
    const [stashSub, ...stashRest] = rest;
    return [...pinned, subcommand, ...(stashSub === undefined ? [] : [stashSub, ...STASH_DIFF_DRIVER_FLAGS]), ...stashRest];
  }
  return [...pinned, subcommand, ...(NO_DIFF_DRIVER_FLAGS[subcommand] ?? []), ...rest];
}

async function runGitSearch(
  targetCwd: string,
  targetPath: string,
  query: SearchQueryInput,
): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  const validation = validateReadOnlyGitArgs(query.pattern);
  if (!validation.ok || !validation.args) {
    return { ok: false, error: validation.error ?? 'Invalid read-only git query' };
  }

  let gitCwd = targetCwd;
  if (fs.existsSync(targetPath) && fs.statSync(targetPath).isDirectory()) {
    gitCwd = targetPath;
  }

  const timeoutMs = query.timeoutSec === undefined
    ? DEFAULT_GIT_TIMEOUT_MS
    : Math.min(Math.max(Math.round(query.timeoutSec * 1000), MIN_GIT_TIMEOUT_MS), MAX_GIT_TIMEOUT_MS);
  const filterConfig = await disabledFilterDriverConfig(gitCwd);
  if (!filterConfig.ok) return filterConfig;
  const res = await execArgs('git', withRepoConfigProgramsDisabled(validation.args, filterConfig.overrides), {
    cwd: gitCwd,
    timeoutMs,
    env: SAFE_GIT_ENV,
  });
  if (res.timedOut) {
    return { ok: false, error: `git ${validation.args[0]} timed out after ${timeoutMs}ms; raise timeoutSec (max ${MAX_GIT_TIMEOUT_MS / 1000})` };
  }

  const subcommand = validation.args[0] ?? '';
  if (res.exitCode !== 0) {
    // `git grep` returns exit code 1 when there are no matches.
    if (subcommand === 'grep' && res.exitCode === 1 && res.stderr.trim().length === 0) {
      return { ok: true, text: '(no matches)' };
    }
    const errText = res.stderr.trim() || `git exited with code ${res.exitCode}`;
    return { ok: false, error: errText };
  }

  // Remote URLs may embed credentials (https://user:token@host); never echo them back to the agent.
  const out = subcommand === 'remote'
    ? res.stdout.trimEnd().replace(/(\w+:\/\/)[^@\s]+@/g, '$1***@')
    : res.stdout.trimEnd();
  return { ok: true, text: out.length > 0 ? out : '(no output)' };
}

function validateQueryShape(raw: unknown, idx: number): { ok: true; query: SearchQueryInput } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: `Query #${idx + 1} must be an object` };
  }

  const obj = raw as Record<string, unknown>;
  const type = obj.type === undefined ? 'text' : obj.type;
  if (typeof type !== 'string' || !VALID_QUERY_TYPES.has(type as QueryType)) {
    return { ok: false, error: `Query #${idx + 1} has invalid type "${String(type)}"; expected text|regex|glob|fuzzy|git` };
  }

  if (typeof obj.pattern !== 'string' || obj.pattern.trim().length === 0) {
    return { ok: false, error: `Query #${idx + 1} must provide a non-empty string pattern` };
  }

  if (obj.path !== undefined && typeof obj.path !== 'string') {
    return { ok: false, error: `Query #${idx + 1} path must be a string` };
  }
  if (obj.glob !== undefined && typeof obj.glob !== 'string') {
    return { ok: false, error: `Query #${idx + 1} glob must be a string` };
  }
  if (obj.outputMode !== undefined && (typeof obj.outputMode !== 'string' || !VALID_OUTPUT_MODES.has(obj.outputMode as OutputMode))) {
    return { ok: false, error: `Query #${idx + 1} has invalid outputMode "${String(obj.outputMode)}"` };
  }
  if (obj.outputMode === 'symbols' && type !== 'text' && type !== 'regex') {
    return { ok: false, error: `Query #${idx + 1} symbols mode requires text or regex` };
  }
  if (obj.sortBy !== undefined && (typeof obj.sortBy !== 'string' || !VALID_SORT_BY.has(obj.sortBy as SortBy))) {
    return { ok: false, error: `Query #${idx + 1} has invalid sortBy "${String(obj.sortBy)}"` };
  }
  if (obj.timeoutSec !== undefined && (typeof obj.timeoutSec !== 'number' || !Number.isFinite(obj.timeoutSec) || obj.timeoutSec <= 0)) {
    return { ok: false, error: `Query #${idx + 1} timeoutSec must be a positive number` };
  }

  return {
    ok: true,
    query: {
      type: type as QueryType,
      pattern: obj.pattern,
      path: obj.path as string | undefined,
      glob: obj.glob as string | undefined,
      caseSensitive: typeof obj.caseSensitive === 'boolean' ? obj.caseSensitive : undefined,
      multiline: typeof obj.multiline === 'boolean' ? obj.multiline : undefined,
      outputMode: obj.outputMode as OutputMode | undefined,
      contextLines: typeof obj.contextLines === 'number' ? obj.contextLines : undefined,
      maxResults: typeof obj.maxResults === 'number' ? obj.maxResults : undefined,
      sortBy: obj.sortBy as SortBy | undefined,
      timeoutSec: obj.timeoutSec as number | undefined,
    },
  };
}

export const batchSearchTool: McpToolDefinition = {
  name: 'batch_search',
  description:
    'Run 1 to 20 parallel text, regex, glob, fuzzy path, or read-only git queries inside the workspace in a single call.',
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  inputSchema: {
    type: 'object',
    properties: {
      cwd: { type: 'string', description: 'Optional workspace-relative or workspace-contained directory' },
      maxChars: { type: 'number', description: 'Optional character budget (200..32000, default 8000)' },
      queries: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_QUERIES,
        items: {
          type: 'object',
          properties: {
            type: { type: 'string', enum: ['text', 'regex', 'glob', 'fuzzy', 'git'], description: 'Defaults to "text" if omitted' },
            pattern: { type: 'string' },
            path: { type: 'string', description: 'Relative path' },
            glob: { type: 'string' },
            caseSensitive: { type: 'boolean' },
            multiline: { type: 'boolean' },
            outputMode: { type: 'string', enum: ['content', 'files_with_matches', 'count', 'symbols'], description: 'symbols returns grouped function locations for text or regex' },
            contextLines: { type: 'number', minimum: 0, maximum: MAX_CONTEXT_LINES },
            maxResults: { type: 'number', minimum: 1, maximum: MAX_ALLOWED_RESULTS },
            sortBy: { type: 'string', enum: ['path', 'mtime'] },
            timeoutSec: { type: 'number', description: 'git only, default 30' },
          },
          required: ['pattern'],
        },
      },
      type: { type: 'string', enum: ['text', 'regex', 'glob', 'fuzzy', 'git'], description: 'Single-query shorthand type (defaults to "text")' },
      // The single-query shorthand also accepts every queries[] field at top level; only the common ones are
      // listed so the always-loaded schema stays under Claude's 8000-byte tools/list budget.
      pattern: { type: 'string', description: 'Single-query shorthand pattern' },
      path: { type: 'string', description: 'Relative path' },
    },
  },

  async handler(
    args: Record<string, unknown>,
    defaultCwd: string,
    context?: ToolHandlerContext,
  ): Promise<ToolCallResult> {
    if (args.queries !== undefined && !Array.isArray(args.queries)) {
      return { content: [{ type: 'text', text: 'queries must be an array' }], isError: true };
    }

    let rawQueries: unknown[] | null = null;
    if (Array.isArray(args.queries)) {
      rawQueries = args.queries;
    } else if (args.query && typeof args.query === 'object' && !Array.isArray(args.query)) {
      rawQueries = [args.query];
    } else if (typeof args.pattern === 'string') {
      rawQueries = [args];
    }

    if (!rawQueries || rawQueries.length < 1 || rawQueries.length > MAX_QUERIES) {
      return {
        content: [{ type: 'text', text: `Provide queries (1..${MAX_QUERIES} items) or top-level pattern` }],
        isError: true,
      };
    }

    const candidatePaths = rawQueries
      .map((q) => (q && typeof q === 'object' && !Array.isArray(q) ? (q as Record<string, unknown>).path : undefined))
      .filter((p): p is string => typeof p === 'string');

    const rootRes = resolveRootCwd(args.cwd, defaultCwd, {
      multiWorkspace: context?.multiWorkspace,
      candidatePaths,
    });
    if (!rootRes.ok) {
      return { content: [{ type: 'text', text: rootRes.error }], isError: true };
    }
    const targetCwd = rootRes.cwd;

    let hasFatalOrSafetyError = false;
    const searchResults: Array<{ mode: OutputMode; result: TextSearchResult } | undefined> = [];
    const sections = await Promise.all(
      rawQueries.map(async (rawQuery, idx): Promise<string> => {
        const parsed = validateQueryShape(rawQuery, idx);
        if (!parsed.ok) {
          hasFatalOrSafetyError = true;
          return `## [${idx + 1}] error\n${parsed.error}`;
        }

        const q = parsed.query;
        const header = `## [${idx + 1}] ${q.type}: ${q.pattern}`;
        const rawPath = q.path ?? '.';
        const safePath = resolveSafePath(targetCwd, rawPath);
        if (!safePath.ok) {
          hasFatalOrSafetyError = true;
          return `${header}\n[error] ${safePath.error}`;
        }

        const targetPath = safePath.resolved;

        if (q.type === 'git') {
          const gitResult = await runGitSearch(targetCwd, targetPath, q);
          if (!gitResult.ok) {
            hasFatalOrSafetyError = true;
            return `${header}\n[error] ${gitResult.error}`;
          }
          return `${header}\n${gitResult.text}`;
        }

        if (!fs.existsSync(targetPath)) {
          return `${header}\n[error] Path does not exist: ${rawPath}`;
        }

        if (q.type === 'glob') {
          try {
            const matches = runGlobSearch(targetCwd, targetPath, q);
            return `${header}\n${matches.length > 0 ? matches.join('\n') : '(no matches)'}`;
          } catch (err) {
            hasFatalOrSafetyError = true;
            return `${header}\n[error] ${(err as Error).message}`;
          }
        }

        if (q.type === 'fuzzy') {
          try {
            const matches = runFuzzyPathSearch(targetCwd, targetPath, q);
            return `${header}\n${matches.length > 0 ? matches.join('\n') : '(no matches)'}`;
          } catch (err) {
            hasFatalOrSafetyError = true;
            return `${header}\n[error] ${(err as Error).message}`;
          }
        }

        if (q.type === 'regex') {
          try {
            new RegExp(q.pattern, (q.caseSensitive ?? true) ? '' : 'i');
          } catch (err) {
            hasFatalOrSafetyError = true;
            return `${header}\n[error] Invalid regex: ${(err as Error).message}`;
          }
        }

        const targetRelPath = path.relative(targetCwd, targetPath).split(path.sep).join('/') || '.';
        const rgAttempt = await tryRgSearch(targetCwd, targetRelPath, q);
        const result = rgAttempt.usedRg ? rgAttempt : runPureNodeTextSearch(targetCwd, targetPath, q);
        if ('error' in result && result.error) {
          hasFatalOrSafetyError = true;
          return `${header}\n[error] ${result.error}`;
        }
        const mode = q.outputMode ?? 'content';
        if (mode === 'content' || mode === 'symbols') searchResults[idx] = { mode, result };
        if (mode === 'symbols' && (result.matches.length > 0 || result.incomplete)) return header;
        const rendered = result.lines.length > 0 ? result.lines.join('\n') : '(no matches)';
        return `${header}\n${rendered}`;
      }),
    );

    const maxChars = clampMaxChars(typeof args.maxChars === 'number' ? args.maxChars : undefined);
    const original = sections.join('\n\n');
    const originalCapped = capOutput(original, maxChars);
    let output = originalCapped.text;
    const symbolIndexes = searchResults.flatMap((search, idx) =>
      search?.mode === 'symbols' && (search.result.matches.length > 0 || search.result.incomplete) ? [idx] : []);
    const noticeFor = (indexes: number[]): string => indexes.length
      ? `\n${INCOMPLETE_SYMBOLS} queries: ${indexes.map((idx) => idx + 1).join(',')}` : '';
    const reservedNotice = noticeFor(symbolIndexes);
    const incompleteIndexes: number[] = [];
    const cache = new Map<string, IndexedOutlineSymbol[] | null>();
    let itemCount = 0;
    let hintChars = 0;
    const fits = (text: string): boolean => text.length <= maxChars && Buffer.byteLength(text) <= HARD_MAX_BYTES;
    const order = [...symbolIndexes, ...searchResults.flatMap((search, idx) => search?.mode === 'content' ? [idx] : [])];
    for (const idx of order) {
      const search = searchResults[idx];
      if (!search || (!search.result.matches.length && !search.result.incomplete)) continue;
      if (originalCapped.truncated) {
        if (search.mode === 'symbols') incompleteIndexes.push(idx);
        continue;
      }
      const grouped = groupSymbolLocations(targetCwd, search.result.matches, cache, search.mode === 'symbols');
      const prefix = `\n\n## [${idx + 1}] ${search.mode === 'symbols' ? 'symbols' : 'function locations'}`;
      let extra = prefix;
      let incomplete = grouped.incomplete || search.result.incomplete;
      for (const line of grouped.lines) {
        const next = `${extra}\n${line}`;
        if (itemCount >= MAX_SYMBOL_ITEMS
          || (search.mode === 'content' && hintChars + next.length > MAX_HINT_CHARS)
          || !fits(output + next + reservedNotice)) {
          incomplete = true;
          break;
        }
        extra = next;
        itemCount++;
      }
      if (extra !== prefix) {
        output += extra;
        if (search.mode === 'content') hintChars += extra.length;
      }
      if (search.mode === 'symbols' && incomplete) incompleteIndexes.push(idx);
    }
    const notice = noticeFor(incompleteIndexes);
    if (notice) {
      const footerStart = originalCapped.truncated ? output.lastIndexOf('\n\n[truncated:') : -1;
      let footer = footerStart >= 0 ? output.slice(footerStart) : '';
      if (footer) output = output.slice(0, footerStart);
      let dropped = false;
      if (footer && !fits(footer + notice)) footer = '\n[content truncated]';
      while (output && !fits(output + footer + notice + (dropped && !footer ? '\n[content truncated]' : ''))) {
        const lastNewline = output.lastIndexOf('\n');
        if (lastNewline > 0) {
          output = output.slice(0, lastNewline);
        } else {
          const lastCode = output.charCodeAt(output.length - 1);
          const prevCode = output.length >= 2 ? output.charCodeAt(output.length - 2) : 0;
          const step = lastCode >= 0xDC00 && lastCode <= 0xDFFF && prevCode >= 0xD800 && prevCode <= 0xDBFF ? 2 : 1;
          output = output.slice(0, -step);
        }
        dropped = true;
      }
      if (footer) footer = footer.replace(/showed \d+ of/, `showed ${output.length} of`);
      output += footer + (dropped && !footer ? '\n[content truncated]' : '') + notice;
    }
    return {
      content: [{ type: 'text', text: output }],
      ...(hasFatalOrSafetyError ? { isError: true } : {}),
    };
  },
};
