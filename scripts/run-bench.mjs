import esbuild from 'esbuild';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const rootDir = path.resolve(import.meta.dirname, '..');
const [mode, ...passthrough] = process.argv.slice(2);

const ENTRY_MAP = {
  offline: path.join(rootDir, 'benchmark', 'offline-analyze.ts'),
  live: path.join(rootDir, 'benchmark', 'live-ab.ts'),
};

if (mode !== 'offline' && mode !== 'live') {
  process.stderr.write('Usage: node scripts/run-bench.mjs <offline|live> [args...]\n');
  process.exit(1);
}

const tmpDir = fs.mkdtempSync(path.join(rootDir, '.turnless-tmp-bench-'));
const outfile = path.join(tmpDir, mode === 'offline' ? 'offline-analyze.mjs' : 'live-ab.mjs');

try {
  await esbuild.build({
    entryPoints: [ENTRY_MAP[mode]],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    logLevel: 'silent',
  });

  execFileSync(process.execPath, [outfile, ...passthrough], {
    cwd: rootDir,
    stdio: 'inherit',
  });
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
