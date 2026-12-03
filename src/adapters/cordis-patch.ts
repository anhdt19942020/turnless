import fs from 'node:fs';
import { detectLineEnding, normalizeLineEndings, writeFileAtomic } from '../core/fs-utils.js';
import { backupOnce } from './shared.js';

export const CORDIS_MARKER_START = '# turnless:start';
export const CORDIS_MARKER_END = '# turnless:end';

export function renderCordisTurnlessBlock(serverPath: string): string {
  return [
    CORDIS_MARKER_START,
    '- insert:',
    '    - id: mcp-turnless',
    '      name: "@deepseek-ai/dsh-mcp-client"',
    '      config:',
    '        serverName: turnless',
    '        transport: stdio',
    '        command: node',
    '        args:',
    `          - ${JSON.stringify(serverPath)}`,
    '          - "--snapshot-instructions"',
    CORDIS_MARKER_END,
  ].join('\n');
}

function findCordisMarkerSpan(lines: string[]): { startIdx: number; endIdx: number } | null {
  let startIdx = -1;
  let endIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (trimmed === CORDIS_MARKER_START) {
      if (startIdx !== -1) throw new Error(`Duplicate ${CORDIS_MARKER_START} marker in cordis.patch.yml`);
      startIdx = i;
    } else if (trimmed === CORDIS_MARKER_END) {
      if (endIdx !== -1) throw new Error(`Duplicate ${CORDIS_MARKER_END} marker in cordis.patch.yml`);
      endIdx = i;
    }
  }
  if (startIdx === -1 && endIdx === -1) return null;
  if (startIdx === -1 || endIdx === -1) {
    throw new Error(`Unpaired turnless marker block (${CORDIS_MARKER_START} / ${CORDIS_MARKER_END})`);
  }
  if (endIdx < startIdx) {
    throw new Error(`Inverted turnless marker block (${CORDIS_MARKER_END} before ${CORDIS_MARKER_START})`);
  }
  return { startIdx, endIdx };
}

function assertYamlPatchSequence(lines: string[]): number {
  let emptyArrayLineIdx = -1;
  let seenSequenceItem = false;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (trimmed === '[]') {
      if (emptyArrayLineIdx !== -1 || seenSequenceItem) {
        throw new Error('Unexpected root [] alongside existing entries in cordis.patch.yml');
      }
      emptyArrayLineIdx = i;
      continue;
    }
    if (trimmed.startsWith('-')) {
      if (emptyArrayLineIdx !== -1) {
        throw new Error('Unexpected YAML list item after root [] in cordis.patch.yml');
      }
      seenSequenceItem = true;
      continue;
    }
    if (!seenSequenceItem) {
      throw new Error(`Expected YAML patch list (or []) in cordis.patch.yml, found: ${trimmed}`);
    }
  }
  return emptyArrayLineIdx;
}

function assertNoUnmanagedTurnlessEntry(lines: string[]): void {
  const joined = lines.join('\n');
  if (/^\s*-?\s*id:\s*["']?mcp-turnless["']?\s*(?:#.*)?$/m.test(joined)
    || /^\s*serverName:\s*["']?turnless["']?\s*(?:#.*)?$/m.test(joined)) {
    throw new Error('Unmanaged turnless entry already exists in cordis.patch.yml without turnless markers');
  }
}

export function hasCordisTurnlessEntry(existing: string): boolean {
  if (existing.trim().length === 0) return false;
  const lf = normalizeLineEndings(existing, '\n');
  const lines = lf.split('\n');
  const span = findCordisMarkerSpan(lines);
  if (!span) return false;
  const slice = lines.slice(span.startIdx, span.endIdx + 1).join('\n');
  return slice.includes('id: mcp-turnless') && slice.includes('@deepseek-ai/dsh-mcp-client');
}

export function upsertCordisTurnlessEntry(existing: string, serverPath: string): string {
  const eol = existing.length > 0 ? detectLineEnding(existing) : '\n';
  const blockLines = renderCordisTurnlessBlock(serverPath).split('\n');

  if (existing.trim().length === 0) {
    return normalizeLineEndings(`${blockLines.join('\n')}\n`, eol);
  }

  const lf = normalizeLineEndings(existing, '\n');
  const lines = lf.split('\n');
  const span = findCordisMarkerSpan(lines);

  if (span) {
    const nextLines = [
      ...lines.slice(0, span.startIdx),
      ...blockLines,
      ...lines.slice(span.endIdx + 1),
    ];
    return normalizeLineEndings(`${nextLines.join('\n').replace(/\n*$/, '\n')}`, eol);
  }

  const emptyArrayIdx = assertYamlPatchSequence(lines);
  assertNoUnmanagedTurnlessEntry(lines);
  if (emptyArrayIdx !== -1) {
    const nextLines = [
      ...lines.slice(0, emptyArrayIdx),
      ...blockLines,
      ...lines.slice(emptyArrayIdx + 1),
    ];
    return normalizeLineEndings(`${nextLines.join('\n').replace(/\n*$/, '\n')}`, eol);
  }

  const trimmedEnd = lf.replace(/\n+$/, '');
  return normalizeLineEndings(`${trimmedEnd}\n${blockLines.join('\n')}\n`, eol);
}

export function stripCordisTurnlessEntry(existing: string): {
  content: string;
  removed: boolean;
  isEmpty: boolean;
} {
  if (existing.length === 0) {
    return { content: '', removed: false, isEmpty: true };
  }

  const eol = detectLineEnding(existing);
  const lf = normalizeLineEndings(existing, '\n');
  const lines = lf.split('\n');
  const span = findCordisMarkerSpan(lines);

  if (!span) {
    return {
      content: existing,
      removed: false,
      isEmpty: existing.trim().length === 0,
    };
  }

  const remaining = [
    ...lines.slice(0, span.startIdx),
    ...lines.slice(span.endIdx + 1),
  ];

  while (remaining.length > 0 && remaining[remaining.length - 1]!.trim() === '') {
    remaining.pop();
  }

  const hasContent = remaining.some((l) => {
    const t = l.trim();
    return t.length > 0 && !t.startsWith('#');
  });
  const hasComments = remaining.some((l) => l.trim().startsWith('#'));

  if (!hasContent && !hasComments) {
    return { content: '', removed: true, isEmpty: true };
  }

  if (!hasContent && hasComments) {
    // Restore valid empty YAML patch list under existing header comments.
    const nextLf = `${remaining.join('\n')}\n[]\n`;
    return {
      content: normalizeLineEndings(nextLf, eol),
      removed: true,
      isEmpty: false,
    };
  }

  return {
    content: normalizeLineEndings(`${remaining.join('\n')}\n`, eol),
    removed: true,
    isEmpty: false,
  };
}

export function upsertCordisPatchFile(
  filePath: string,
  serverPath: string,
  dryRun: boolean,
  actions: string[],
): void {
  const existing = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
  const updated = upsertCordisTurnlessEntry(existing, serverPath);
  if (dryRun) {
    actions.push(`would upsert turnless MCP patch entry in ${filePath}`);
    return;
  }
  backupOnce(filePath, false, actions);
  writeFileAtomic(filePath, updated);
  actions.push(`updated turnless MCP patch entry in ${filePath}`);
}

export function removeCordisPatchFile(
  filePath: string,
  dryRun: boolean,
  actions: string[],
): void {
  if (!fs.existsSync(filePath)) return;
  const existing = fs.readFileSync(filePath, 'utf8');
  const stripped = stripCordisTurnlessEntry(existing);
  if (!stripped.removed) return;

  if (dryRun) {
    actions.push(
      stripped.isEmpty
        ? `would remove ${filePath}`
        : `would remove turnless MCP patch entry from ${filePath}`,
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
  actions.push(`removed turnless MCP patch entry from ${filePath}`);
}
