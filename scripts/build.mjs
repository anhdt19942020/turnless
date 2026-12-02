import esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';

const rootDir = path.resolve(import.meta.dirname, '..');
const distDir = path.join(rootDir, 'dist');

fs.rmSync(distDir, { recursive: true, force: true });
fs.mkdirSync(distDir, { recursive: true });

const shared = {
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  logLevel: 'info',
};

const targets = [
  {
    entryPoints: [path.join(rootDir, 'src/cli.ts')],
    outfile: path.join(distDir, 'cli.mjs'),
    banner: { js: '#!/usr/bin/env node' },
  },
  {
    entryPoints: [path.join(rootDir, 'src/server-entry.ts')],
    outfile: path.join(distDir, 'server.mjs'),
    banner: { js: '#!/usr/bin/env node' },
  },
  {
    entryPoints: [path.join(rootDir, 'src/hooks/claude-session-start.ts')],
    outfile: path.join(distDir, 'claude-session-start.mjs'),
  },
  {
    entryPoints: [path.join(rootDir, 'src/hooks/cursor-session-start.ts')],
    outfile: path.join(distDir, 'cursor-session-start.mjs'),
  },
  {
    entryPoints: [path.join(rootDir, 'src/hooks/antigravity-session-start.ts')],
    outfile: path.join(distDir, 'antigravity-session-start.mjs'),
  },
  {
    entryPoints: [path.join(rootDir, 'src/hooks/codex-session-start.ts')],
    outfile: path.join(distDir, 'codex-session-start.mjs'),
  },
  {
    entryPoints: [path.join(rootDir, 'src/hooks/gemini-session-start.ts')],
    outfile: path.join(distDir, 'gemini-session-start.mjs'),
  },
  {
    entryPoints: [path.join(rootDir, 'src/snapshot/snapshot.ts')],
    outfile: path.join(distDir, 'snapshot-lib.mjs'),
  },
];

for (const target of targets) {
  await esbuild.build({ ...shared, ...target });
}
