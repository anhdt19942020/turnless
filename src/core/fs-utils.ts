import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'coverage',
  '.next',
  '.nuxt',
  '.svelte-kit',
  'vendor',
  '__pycache__',
  '.venv',
  'target',
  '.turnless-tmp',
]);

export function isBinaryBuffer(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 4096);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export function detectLineEnding(text: string): '\r\n' | '\n' {
  const crlf = text.indexOf('\r\n');
  const lf = text.indexOf('\n');
  if (crlf !== -1 && (lf === -1 || crlf < lf)) {
    return '\r\n';
  }
  return '\n';
}

export function normalizeLineEndings(text: string, eol: '\r\n' | '\n'): string {
  const lf = text.replace(/\r\n/g, '\n');
  return eol === '\r\n' ? lf.replace(/\n/g, '\r\n') : lf;
}

export interface WalkFileEntry {
  absPath: string;
  relPath: string;
  mtimeMs: number;
  size: number;
}

export interface WalkOptions {
  skipDirs?: Set<string>;
  maxFiles?: number;
  includeHidden?: boolean;
}

export function walkFiles(rootDir: string, opts: WalkOptions = {}): WalkFileEntry[] {
  const skipDirs = opts.skipDirs ?? DEFAULT_SKIP_DIRS;
  const maxFiles = opts.maxFiles ?? 20000;
  const results: WalkFileEntry[] = [];
  const stack: string[] = [rootDir];

  while (stack.length > 0 && results.length < maxFiles) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (results.length >= maxFiles) break;
      if (entry.isSymbolicLink()) continue; // never follow symlinks out of workspace
      if (!opts.includeHidden && entry.name.startsWith('.') && entry.name !== '.github') {
        if (entry.isDirectory()) continue;
      }

      const absPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (skipDirs.has(entry.name)) continue;
        stack.push(absPath);
        continue;
      }

      if (!entry.isFile()) continue;
      try {
        const stat = fs.statSync(absPath);
        results.push({
          absPath,
          relPath: path.relative(rootDir, absPath).replace(/\\/g, '/'),
          mtimeMs: stat.mtimeMs,
          size: stat.size,
        });
      } catch {
        continue;
      }
    }
  }

  return results;
}

export function writeFileAtomic(filePath: string, content: string | Buffer): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpName = `.turnless-tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const tmpPath = path.join(dir, tmpName);
  fs.writeFileSync(tmpPath, content);
  fs.renameSync(tmpPath, filePath);
}
