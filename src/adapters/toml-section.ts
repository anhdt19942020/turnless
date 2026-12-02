import fs from 'node:fs';
import { detectLineEnding, normalizeLineEndings, writeFileAtomic } from '../core/fs-utils.js';
import { backupOnce } from './shared.js';

export const CODEX_SECTION_NAME = 'mcp_servers.turnless';

export function renderCodexMcpSection(serverPath: string): string {
  return [
    `[${CODEX_SECTION_NAME}]`,
    'command = "node"',
    `args = [${JSON.stringify(serverPath)}]`,
  ].join('\n');
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Scan one TOML line outside multi-line strings, stripping comments and tracking
 * multi-line quote transitions (`"""` / `'''`) and array bracket depth.
 */
function scanTomlLineCode(
  line: string,
  state: { inMultiQuote: '"""' | "'''" | null; bracketDepth: number },
): string {
  let code = '';
  let inlineQuote: '"' | "'" | null = null;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    const tri = line.slice(i, i + 3);

    if (state.inMultiQuote) {
      if (state.inMultiQuote === '"""' && ch === '\\') {
        i++;
        continue;
      }
      if (tri === state.inMultiQuote) {
        state.inMultiQuote = null;
        i += 2;
      }
      continue;
    }

    if (inlineQuote) {
      code += ch;
      if (inlineQuote === '"' && ch === '\\' && i + 1 < line.length) {
        code += line[i + 1]!;
        i++;
        continue;
      }
      if (ch === inlineQuote) {
        inlineQuote = null;
      }
      continue;
    }

    if (ch === '#') {
      break;
    }

    if (tri === '"""' || tri === "'''") {
      state.inMultiQuote = tri;
      code += tri;
      i += 2;
      continue;
    }

    if (ch === '"' || ch === "'") {
      inlineQuote = ch;
      code += ch;
      continue;
    }

    if (ch === '[') {
      state.bracketDepth++;
    } else if (ch === ']' && state.bracketDepth > 0) {
      state.bracketDepth--;
    }

    code += ch;
  }

  return code;
}

/**
 * Scan TOML lines tracking multi-line strings, arrays, and comments, and return
 * [startIdx, endIdxExclusive] of the target `[sectionName]` table if present.
 * Fails closed on inline-table or dotted child key conflicts.
 */
function locateTomlTableSection(
  lines: string[],
  sectionName: string,
): { startIdx: number; endIdx: number } | null {
  const headerRe = new RegExp(`^\\s*\\[\\s*${escapeRegExp(sectionName)}\\s*\\]\\s*$`);
  const anyHeaderRe = /^\s*\[(?:\[)?\s*([^\]]+?)\s*(?:\])?\]\s*$/;

  const state: { inMultiQuote: '"""' | "'''" | null; bracketDepth: number } = {
    inMultiQuote: null,
    bracketDepth: 0,
  };
  let currentTable = '';
  let targetStart = -1;
  let targetEnd = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const wasInMulti = state.inMultiQuote !== null;
    const wasInArray = state.bracketDepth > 0;
    const code = scanTomlLineCode(line, state);
    if (wasInMulti || wasInArray) {
      continue;
    }

    const trimmed = code.trim();
    if (!trimmed) continue;

    const headerMatch = anyHeaderRe.exec(trimmed);
    if (headerMatch && !trimmed.includes('=')) {
      if (targetStart !== -1 && targetEnd === -1) {
        targetEnd = i;
      }
      currentTable = headerMatch[1]!.trim();
      if (headerRe.test(trimmed)) {
        if (targetStart !== -1) {
          throw new Error(`Duplicate [${sectionName}] section in TOML config`);
        }
        targetStart = i;
        targetEnd = -1;
      }
      continue;
    }

    // Check for inline/dotted key conflicts before entering a safe section.
    if (
      currentTable === ''
      && (/^mcp_servers\s*=/.test(trimmed) || /^mcp_servers\.turnless(?:\.[^=\s]+)?\s*=/.test(trimmed))
    ) {
      throw new Error(`Cannot merge [${sectionName}]: inline or dotted mcp_servers assignment already exists`);
    }
    if (currentTable === 'mcp_servers' && /^turnless(?:\.[^=\s]+)?\s*=/.test(trimmed)) {
      throw new Error(`Cannot merge [${sectionName}]: inline or dotted turnless assignment already exists under [mcp_servers]`);
    }
  }

  if (targetStart === -1) return null;
  if (targetEnd === -1) targetEnd = lines.length;
  return { startIdx: targetStart, endIdx: targetEnd };
}

export function hasTomlTableSection(existing: string, sectionName = CODEX_SECTION_NAME): boolean {
  if (existing.trim().length === 0) return false;
  const lf = normalizeLineEndings(existing, '\n');
  return locateTomlTableSection(lf.split('\n'), sectionName) !== null;
}

export function upsertTomlTableSection(
  existing: string,
  sectionName: string,
  sectionBody: string,
): string {
  const eol = existing.length > 0 ? detectLineEnding(existing) : '\n';
  const bodyLines = normalizeLineEndings(sectionBody, '\n').trim().split('\n');

  if (existing.trim().length === 0) {
    return normalizeLineEndings(`${bodyLines.join('\n')}\n`, eol);
  }

  const lf = normalizeLineEndings(existing, '\n');
  const lines = lf.split('\n');
  const span = locateTomlTableSection(lines, sectionName);

  if (span) {
    // Preserve one blank line before the next section if there was one.
    const hadTrailingBlank = span.endIdx < lines.length && lines[span.endIdx - 1]?.trim() === '';
    const replacement = hadTrailingBlank ? [...bodyLines, ''] : bodyLines;
    const nextLines = [
      ...lines.slice(0, span.startIdx),
      ...replacement,
      ...lines.slice(span.endIdx),
    ];
    return normalizeLineEndings(`${nextLines.join('\n').replace(/\n*$/, '\n')}`, eol);
  }

  const trimmedEnd = lf.replace(/\n+$/, '');
  return normalizeLineEndings(`${trimmedEnd}\n\n${bodyLines.join('\n')}\n`, eol);
}

export function stripTomlTableSection(
  existing: string,
  sectionName = CODEX_SECTION_NAME,
): { content: string; removed: boolean; isEmpty: boolean } {
  if (existing.length === 0) {
    return { content: '', removed: false, isEmpty: true };
  }

  const eol = detectLineEnding(existing);
  const lf = normalizeLineEndings(existing, '\n');
  const lines = lf.split('\n');
  const span = locateTomlTableSection(lines, sectionName);

  if (!span) {
    return {
      content: existing,
      removed: false,
      isEmpty: existing.trim().length === 0,
    };
  }

  const before = lines.slice(0, span.startIdx);
  const after = lines.slice(span.endIdx);

  while (before.length > 0 && before[before.length - 1]!.trim() === '') {
    before.pop();
  }
  while (after.length > 0 && after[0]!.trim() === '') {
    after.shift();
  }

  let nextLf = '';
  if (before.length > 0 && after.length > 0) {
    nextLf = `${before.join('\n')}\n\n${after.join('\n')}\n`;
  } else if (before.length > 0) {
    nextLf = `${before.join('\n')}\n`;
  } else if (after.length > 0) {
    nextLf = `${after.join('\n')}\n`;
  }

  const isEmpty = nextLf.trim().length === 0;
  return {
    content: isEmpty ? '' : normalizeLineEndings(nextLf, eol),
    removed: true,
    isEmpty,
  };
}

export function upsertCodexMcpConfig(
  filePath: string,
  serverPath: string,
  dryRun: boolean,
  actions: string[],
): void {
  const existing = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
  const updated = upsertTomlTableSection(
    existing,
    CODEX_SECTION_NAME,
    renderCodexMcpSection(serverPath),
  );
  if (dryRun) {
    actions.push(`would update [${CODEX_SECTION_NAME}] in ${filePath}`);
    return;
  }
  backupOnce(filePath, false, actions);
  writeFileAtomic(filePath, updated);
  actions.push(`updated [${CODEX_SECTION_NAME}] in ${filePath}`);
}

export function removeCodexMcpConfig(
  filePath: string,
  dryRun: boolean,
  actions: string[],
): void {
  if (!fs.existsSync(filePath)) return;
  const existing = fs.readFileSync(filePath, 'utf8');
  const stripped = stripTomlTableSection(existing, CODEX_SECTION_NAME);
  if (!stripped.removed) return;

  if (dryRun) {
    actions.push(
      stripped.isEmpty
        ? `would remove ${filePath}`
        : `would remove [${CODEX_SECTION_NAME}] from ${filePath}`,
    );
    return;
  }

  if (stripped.isEmpty) {
    fs.rmSync(filePath, { force: true });
    actions.push(`removed ${filePath}`);
    return;
  }
  backupOnce(filePath, false, actions);
  writeFileAtomic(filePath, stripped.content);
  actions.push(`removed [${CODEX_SECTION_NAME}] from ${filePath}`);
}
