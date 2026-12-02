import fs from 'node:fs';
import { detectLineEnding, normalizeLineEndings, writeFileAtomic } from '../core/fs-utils.js';
import { backupOnce } from './shared.js';

export const MANAGED_START = '<!-- turnless:start -->';
export const MANAGED_END = '<!-- turnless:end -->';

interface MarkerSpan {
  startLineIdx: number;
  endLineIdx: number;
}

function findManagedMarkerSpan(lines: string[]): MarkerSpan | null {
  let startLineIdx = -1;
  let endLineIdx = -1;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (trimmed === MANAGED_START) {
      if (startLineIdx !== -1) {
        throw new Error(`Duplicate ${MANAGED_START} marker found`);
      }
      startLineIdx = i;
    } else if (trimmed === MANAGED_END) {
      if (endLineIdx !== -1) {
        throw new Error(`Duplicate ${MANAGED_END} marker found`);
      }
      endLineIdx = i;
    }
  }

  if (startLineIdx === -1 && endLineIdx === -1) {
    return null;
  }
  if (startLineIdx === -1 || endLineIdx === -1) {
    throw new Error(`Unpaired turnless marker block (${MANAGED_START} / ${MANAGED_END})`);
  }
  if (endLineIdx < startLineIdx) {
    throw new Error(`Inverted turnless marker block (${MANAGED_END} appears before ${MANAGED_START})`);
  }
  return { startLineIdx, endLineIdx };
}

export function hasManagedBlock(existing: string): boolean {
  if (existing.trim().length === 0) return false;
  const lf = normalizeLineEndings(existing, '\n');
  return findManagedMarkerSpan(lf.split('\n')) !== null;
}

export function upsertManagedBlock(existing: string, body: string): string {
  const eol = existing.length > 0 ? detectLineEnding(existing) : '\n';
  const bodyLf = normalizeLineEndings(body, '\n').trim();
  const blockLines = [MANAGED_START, bodyLf, MANAGED_END];

  if (existing.trim().length === 0) {
    return normalizeLineEndings(`${blockLines.join('\n')}\n`, eol);
  }

  const lf = normalizeLineEndings(existing, '\n');
  const lines = lf.split('\n');
  const span = findManagedMarkerSpan(lines);

  if (span) {
    const nextLines = [
      ...lines.slice(0, span.startLineIdx),
      ...blockLines,
      ...lines.slice(span.endLineIdx + 1),
    ];
    const joined = nextLines.join('\n').replace(/\n*$/, '\n');
    return normalizeLineEndings(joined, eol);
  }

  const trimmedEnd = lf.replace(/\n+$/, '');
  const joined = `${trimmedEnd}\n\n${blockLines.join('\n')}\n`;
  return normalizeLineEndings(joined, eol);
}

export function stripManagedBlock(existing: string): {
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
  const span = findManagedMarkerSpan(lines);

  if (!span) {
    return {
      content: existing,
      removed: false,
      isEmpty: existing.trim().length === 0,
    };
  }

  const before = lines.slice(0, span.startLineIdx);
  const after = lines.slice(span.endLineIdx + 1);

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

export function upsertManagedBlockFile(
  filePath: string,
  body: string,
  dryRun: boolean,
  actions: string[],
): void {
  const existing = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
  const updated = upsertManagedBlock(existing, body);
  if (dryRun) {
    actions.push(`would upsert managed turnless block in ${filePath}`);
    return;
  }
  backupOnce(filePath, false, actions);
  writeFileAtomic(filePath, updated);
  actions.push(`updated managed turnless block in ${filePath}`);
}

export function removeManagedBlockFile(
  filePath: string,
  dryRun: boolean,
  actions: string[],
): void {
  if (!fs.existsSync(filePath)) return;
  const existing = fs.readFileSync(filePath, 'utf8');
  const stripped = stripManagedBlock(existing);
  if (!stripped.removed) return;

  if (dryRun) {
    actions.push(
      stripped.isEmpty
        ? `would remove ${filePath}`
        : `would remove managed turnless block from ${filePath}`,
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
  actions.push(`removed managed turnless block from ${filePath}`);
}
