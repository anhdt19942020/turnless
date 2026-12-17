import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const repoRoot = path.resolve(import.meta.dirname, '..');

let tmpRoot = '';
let compiledDir = '';
let workspaceDir = '';
let outsideDir = '';

let batchSearchTool;
let outlineTool;
let readRangesTool;

function textOf(result) {
  return result.content.map((c) => c.text).join('\n');
}

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'turnless-tools-read-'));
  compiledDir = path.join(tmpRoot, 'compiled');
  workspaceDir = path.join(tmpRoot, 'workspace');
  outsideDir = path.join(tmpRoot, 'outside');

  fs.mkdirSync(compiledDir, { recursive: true });
  fs.mkdirSync(path.join(workspaceDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(workspaceDir, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(workspaceDir, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(workspaceDir, 'config'), { recursive: true });
  fs.mkdirSync(path.join(workspaceDir, 'assets'), { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  await esbuild.build({
    entryPoints: [
      path.join(repoRoot, 'src/tools/batch-search.ts'),
      path.join(repoRoot, 'src/tools/outline.ts'),
      path.join(repoRoot, 'src/tools/read-ranges.ts'),
    ],
    outdir: compiledDir,
    outExtension: { '.js': '.mjs' },
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    logLevel: 'silent',
  });

  const batchMod = await import(pathToFileURL(path.join(compiledDir, 'batch-search.mjs')).href);
  const outlineMod = await import(pathToFileURL(path.join(compiledDir, 'outline.mjs')).href);
  const readMod = await import(pathToFileURL(path.join(compiledDir, 'read-ranges.mjs')).href);

  batchSearchTool = batchMod.batchSearchTool;
  outlineTool = outlineMod.outlineTool;
  readRangesTool = readMod.readRangesTool;

  // Populate fixture workspace files
  fs.writeFileSync(
    path.join(workspaceDir, 'src/sample.ts'),
    [
      'export interface UserProfile {',
      '  id: string;',
      '  name: string;',
      '}',
      '',
      'export type UserRole = "admin" | "member";',
      '',
      'export enum Status {',
      '  Active = 1,',
      '  Disabled = 0,',
      '}',
      '',
      'export const DEFAULT_ROLE: UserRole = "member";',
      '',
      'export const makeGreeting = (name: string): string => {',
      '  return `Hello, ${name}`;',
      '};',
      '',
      'export class AccountService {',
      '  private active = true;',
      '',
      '  async findUser(id: string): Promise<UserProfile | null> {',
      '    if (!this.active) return null;',
      '    return { id, name: "Alice" };',
      '  }',
      '',
      '  deactivate(): void {',
      '    this.active = false;',
      '  }',
      '}',
      '',
      'export function formatUser(user: UserProfile): string {',
      '  return `${user.id}:${user.name}`;',
      '}',
    ].join('\n'),
  );

  // Add extra TypeScript fixtures for outline accuracy & symbol resolution
  fs.writeFileSync(
    path.join(workspaceDir, 'src/complex.ts'),
    [
      'export interface ScanOptions {',
      '  strict?: boolean;',
      '}',
      '',
      'export function findBraceBlockEnd(',
      '  lines: string[],',
      '  startIdx: number,',
      '  opts: ScanOptions = {},',
      '): {',
      '  ok: true;',
      '  endLine: number;',
      '} | {',
      '  ok: false;',
      '  error: string;',
      '} {',
      '  if (lines.length === 0) {',
      '    return { ok: false, error: "empty" };',
      '  }',
      '  return { ok: true, endLine: startIdx + lines.length };',
      '}',
      '',
      'export class AlphaRunner {',
      '  run(',
      '    config: { dry?: boolean } = {},',
      '  ): number {',
      '    return config.dry ? 0 : 1;',
      '  }',
      '}',
      '',
      'export class BetaRunner {',
      '  run(label: string): string {',
      '    return label;',
      '  }',
      '}',
      '',
      'export const CONFIG = {',
      '  handler: (x: number) => {',
      '    return x + 1;',
      '  },',
      '  extra: true,',
      '};',
      '',
      'export function makeChecker(): () => { ok: boolean } {',
      '  return () => ({ ok: true });',
      '}',
    ].join('\n'),
  );

  fs.writeFileSync(
    path.join(workspaceDir, 'docs/changelog-sample.md'),
    [
      '# Changelog',
      '',
      '## v0.2.0',
      'Multi-harness release.',
      '',
      '## v0.1.0',
      'Initial release.',
    ].join('\n'),
  );

  fs.writeFileSync(
    path.join(workspaceDir, 'src/typed-arrows.ts'),
    [
      'export const typedChecker: (x: number) => { ok: boolean } = (x) => {',
      '  return { ok: x > 0 };',
      '};',
    ].join('\n'),
  );

  fs.writeFileSync(
    path.join(workspaceDir, 'src/notes.txt'),
    [
      'alpha line one',
      'target TOKEN_UPPER here',
      'middle line',
      'alpha block start',
      'inside block value=42',
      'alpha block end',
      'token_lower match',
    ].join('\n'),
  );

  fs.writeFileSync(
    path.join(workspaceDir, 'scripts/app.py'),
    [
      'class WorkerPool:',
      '    def __init__(self, size: int):',
      '        self.size = size',
      '',
      '    async def run_job(',
      '        self,',
      '        job_id: str,',
      '    ) -> bool:',
      '        return True',
      '',
      'def helper_func(x: int) -> int:',
      '    return x + 1',
    ].join('\n'),
  );

  fs.writeFileSync(
    path.join(workspaceDir, 'docs/guide.md'),
    [
      '# Main Title',
      '',
      'Intro text here.',
      '',
      '## Setup Section',
      '',
      '```bash',
      '# not a markdown heading',
      'echo "TOKEN_UPPER"',
      '```',
      '',
      '### Subsection A',
      'Details A.',
      '',
      '## Usage Section',
      'Usage details.',
    ].join('\n'),
  );

  fs.writeFileSync(
    path.join(workspaceDir, 'config/settings.json'),
    [
      '{',
      '  "name": "turnless-fixture",',
      '  "features": {',
      '    "search": true,',
      '    "outline": true',
      '  },',
      '  "version": 1',
      '}',
    ].join('\n'),
  );

  fs.writeFileSync(
    path.join(workspaceDir, 'config/pipeline.yml'),
    [
      'version: 2',
      'jobs:',
      '  test:',
      '    runs-on: ubuntu-latest',
    ].join('\n'),
  );

  fs.writeFileSync(
    path.join(workspaceDir, 'assets/blob.bin'),
    Buffer.from([0x41, 0x42, 0x00, 0x43, 0x54, 0x4f, 0x4b, 0x45, 0x4e, 0x00]),
  );

  fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'TOP_SECRET_VALUE');

  // Set deterministic mtimes for sortBy: 'mtime' tests
  const oldTime = new Date('2024-01-01T00:00:00Z');
  const newTime = new Date('2026-06-01T00:00:00Z');
  fs.utimesSync(path.join(workspaceDir, 'src/notes.txt'), oldTime, oldTime);
  fs.utimesSync(path.join(workspaceDir, 'src/complex.ts'), oldTime, oldTime);
  fs.utimesSync(path.join(workspaceDir, 'src/typed-arrows.ts'), oldTime, oldTime);
  fs.utimesSync(path.join(workspaceDir, 'src/sample.ts'), newTime, newTime);

  // Initialize git repo in workspaceDir
  execFileSync('git', ['init'], { cwd: workspaceDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: workspaceDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: workspaceDir, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: workspaceDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'initial fixture commit'], { cwd: workspaceDir, stdio: 'ignore' });
});

after(() => {
  if (tmpRoot && fs.existsSync(tmpRoot)) {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

describe('batch_search tool', () => {
  it('runs text, regex (single & multiline), glob, and output modes', async () => {
    const res = await batchSearchTool.handler(
      {
        queries: [
          { type: 'text', pattern: 'TOKEN_UPPER', caseSensitive: true, outputMode: 'content' },
          { type: 'text', pattern: 'token_upper', caseSensitive: false, outputMode: 'count' },
          { type: 'text', pattern: 'AccountService', outputMode: 'files_with_matches', glob: '*.ts' },
          { type: 'regex', pattern: 'alpha block start[\\s\\S]*?value=42', multiline: true, path: 'src' },
          { type: 'glob', pattern: '**/*.{ts,py}', sortBy: 'path' },
        ],
      },
      workspaceDir,
    );

    assert.equal(res.isError, undefined);
    const out = textOf(res);

    // Query 1: case-sensitive TOKEN_UPPER appears in src/notes.txt and docs/guide.md, never binary blob
    assert.match(out, /src\/notes\.txt:2: target TOKEN_UPPER here/);
    assert.match(out, /docs\/guide\.md:9: echo "TOKEN_UPPER"/);
    assert.doesNotMatch(out, /blob\.bin/);

    // Query 2: case-insensitive count
    assert.match(out, /src\/notes\.txt:1/);
    assert.match(out, /docs\/guide\.md:1/);

    // Query 3: files_with_matches with *.ts glob
    assert.match(out, /## \[3\] text: AccountService\nsrc\/sample\.ts/);

    // Query 4: multiline regex match starts on line 4 of src/notes.txt
    assert.match(out, /src\/notes\.txt:4: alpha block start/);

    // Query 5: glob **/*.{ts,py}
    assert.match(out, /scripts\/app\.py/);
    assert.match(out, /src\/sample\.ts/);
  });

  it('supports contextLines, sortBy mtime, and maxResults', async () => {
    const res = await batchSearchTool.handler(
      {
        queries: [
          { type: 'text', pattern: 'inside block', path: 'src/notes.txt', contextLines: 1 },
          { type: 'glob', pattern: 'src/*', sortBy: 'mtime', maxResults: 1 },
        ],
      },
      workspaceDir,
    );

    assert.equal(res.isError, undefined);
    const out = textOf(res);
    assert.match(out, /src\/notes\.txt-4- alpha block start/);
    assert.match(out, /src\/notes\.txt:5: inside block value=42/);
    assert.match(out, /src\/notes\.txt-6- alpha block end/);
    assert.match(out, /## \[2\] glob: src\/\*\nsrc\/sample\.ts$/m);
  });

  it('executes read-only git queries (status, log, branch, tag)', async () => {
    const res = await batchSearchTool.handler(
      {
        queries: [
          { type: 'git', pattern: 'status --short' },
          { type: 'git', pattern: 'log --oneline -n 3' },
          { type: 'git', pattern: 'branch -vv' },
          { type: 'git', pattern: 'tag --list' },
        ],
      },
      workspaceDir,
    );

    assert.equal(res.isError, undefined);
    const out = textOf(res);
    assert.match(out, /initial fixture commit/);
  });

  it('blocks mutating or injected git queries', async () => {
    const blockedPatterns = [
      'push origin main',
      'stash',
      'stash drop',
      'branch -D feature',
      'branch -v -Df main',
      'branch -l -mf old new',
      'branch --unset-upstream',
      'branch --set-upstream-to=origin/main',
      'tag -a v1 --contains HEAD',
      'diff --no-index /a /b',
      'status; rm -rf /',
    ];

    for (const pattern of blockedPatterns) {
      const res = await batchSearchTool.handler(
        { queries: [{ type: 'git', pattern }] },
        workspaceDir,
      );
      assert.equal(res.isError, true, `Expected blocked error for git "${pattern}"`);
      assert.match(textOf(res), /not in the read-only allowlist|Only "stash list"|Disallowed git|Shell metacharacter/i);
    }
  });

  it('rejects path traversal and external absolute paths with boundary hints, and caps output via maxChars', async () => {
    const wsReal = fs.realpathSync(workspaceDir);
    const traversal = await batchSearchTool.handler(
      { queries: [{ type: 'text', pattern: 'SECRET', path: '../outside' }] },
      workspaceDir,
    );
    assert.equal(traversal.isError, true);
    assert.match(textOf(traversal), /\[error\] Path escapes workspace boundary:/);
    assert.ok(textOf(traversal).includes(wsReal));
    assert.match(textOf(traversal), /relative to it/i);
    assert.doesNotMatch(textOf(traversal), /symlink|junction/i);

    const externalAbs = await batchSearchTool.handler(
      { queries: [{ type: 'text', pattern: 'SECRET', path: outsideDir }] },
      workspaceDir,
    );
    assert.equal(externalAbs.isError, true);
    assert.match(textOf(externalAbs), /\[error\] Path escapes workspace boundary:/);
    assert.ok(textOf(externalAbs).includes(wsReal));
    assert.match(textOf(externalAbs), /relative to it/i);
    assert.doesNotMatch(textOf(externalAbs), /symlink|junction/i);

    const capped = await batchSearchTool.handler(
      {
        queries: [{ type: 'regex', pattern: '.' }],
        maxChars: 200,
      },
      workspaceDir,
    );
    assert.equal(capped.isError, undefined);
    assert.match(textOf(capped), /\[truncated:/);

    const tooMany = await batchSearchTool.handler(
      {
        queries: Array.from({ length: 21 }, () => ({ type: 'text', pattern: 'a' })),
      },
      workspaceDir,
    );
    assert.equal(tooMany.isError, true);
    assert.match(textOf(tooMany), /1\.\.20/);
  });

  it('supports top-level single-query shorthand and default type text', async () => {
    const singleRes = await batchSearchTool.handler(
      { pattern: 'TOKEN_UPPER' },
      workspaceDir,
    );
    assert.equal(singleRes.isError, undefined);
    assert.match(textOf(singleRes), /src\/notes\.txt:2: target TOKEN_UPPER here/);

    const defaultTypeRes = await batchSearchTool.handler(
      { queries: [{ pattern: 'TOKEN_UPPER', outputMode: 'files_with_matches' }] },
      workspaceDir,
    );
    assert.equal(defaultTypeRes.isError, undefined);
    assert.match(textOf(defaultTypeRes), /src\/notes\.txt/);
  });

  it('supports case-insensitive glob and path-only fuzzy search with basename priority', async () => {
    const globCase = await batchSearchTool.handler(
      {
        queries: [
          { type: 'glob', pattern: 'SRC/*.TS', caseSensitive: true },
          { type: 'glob', pattern: 'SRC/*.TS', caseSensitive: false },
        ],
      },
      workspaceDir,
    );
    assert.equal(globCase.isError, undefined);
    const globOut = textOf(globCase);
    assert.match(globOut, /## \[1\] glob: SRC\/\*\.TS\n\(no matches\)/);
    assert.match(globOut, /## \[2\] glob: SRC\/\*\.TS\n[\s\S]*src\/sample\.ts/);

    const fuzzyRes = await batchSearchTool.handler(
      {
        queries: [
          { type: 'fuzzy', pattern: 'sample', maxResults: 2 },
          { type: 'fuzzy', pattern: 'setjson' },
          { type: 'fuzzy', pattern: 'ts', maxResults: 1 },
        ],
      },
      workspaceDir,
    );
    assert.equal(fuzzyRes.isError, undefined);
    const fuzzyOut = textOf(fuzzyRes);
    assert.match(fuzzyOut, /## \[1\] fuzzy: sample\nsrc\/sample\.ts/);
    assert.match(fuzzyOut, /## \[2\] fuzzy: setjson\nconfig\/settings\.json/);
    assert.match(fuzzyOut, /## \[3\] fuzzy: ts\n[^\n]+\n\.\.\. \(\+\d+ more matches\)/);
  });
});

describe('batch_outline tool', () => {
  it('extracts symbols and line ranges for TS, Python, Markdown, JSON, and YAML', async () => {
    const res = await outlineTool.handler(
      {
        paths: [
          'src/sample.ts',
          'scripts/app.py',
          'docs/guide.md',
          'config/settings.json',
          'config/pipeline.yml',
        ],
      },
      workspaceDir,
    );

    assert.equal(res.isError, undefined);
    const out = textOf(res);

    // TypeScript
    assert.match(out, /interface UserProfile \[1-4\]/);
    assert.match(out, /type UserRole \[6-6\]/);
    assert.match(out, /enum Status \[8-11\]/);
    assert.match(out, /const DEFAULT_ROLE \[13-13\]/);
    assert.match(out, /function makeGreeting \[15-17\]/);
    assert.match(out, /class AccountService \[19-30\]/);
    assert.match(out, /  method findUser\(id: string\) \[22-25\]/);
    assert.match(out, /  method deactivate\(\) \[27-29\]/);
    assert.match(out, /function formatUser\(user: UserProfile\) \[32-34\]/);

    // Python
    assert.match(out, /class WorkerPool \[1-9\]/);
    assert.match(out, /  method \(def\) __init__\(self, size: int\) \[2-3\]/);
    assert.match(out, /  method \(async def\) run_job/);
    assert.match(out, /def helper_func\(x: int\) \[11-12\]/);

    // Markdown (fenced `# not a markdown heading` must be ignored)
    assert.match(out, /h1 Main Title \[1-16\]/);
    assert.match(out, /  h2 Setup Section \[5-13\]/);
    assert.match(out, /    h3 Subsection A \[12-13\]/);
    assert.match(out, /  h2 Usage Section \[15-16\]/);
    assert.doesNotMatch(out, /not a markdown heading/);

    // JSON
    assert.match(out, /key name \[2-2\]/);
    assert.match(out, /key features \[3-6\]/);
    assert.match(out, /key version \[7-7\]/);

    // YAML
    assert.match(out, /key version \[1-1\]/);
    assert.match(out, /key jobs \[2-4\]/);
  });

  it('rejects path traversal and invalid counts', async () => {
    const traversal = await outlineTool.handler(
      { paths: ['../outside/secret.txt'] },
      workspaceDir,
    );
    assert.equal(traversal.isError, true);
    assert.match(textOf(traversal), /escapes workspace boundary/i);

    const emptyPaths = await outlineTool.handler({ paths: [] }, workspaceDir);
    assert.equal(emptyPaths.isError, true);
  });

  it('supports single-file path shorthand', async () => {
    const res = await outlineTool.handler({ path: 'src/sample.ts' }, workspaceDir);
    assert.equal(res.isError, undefined);
    assert.match(textOf(res), /class AccountService \[19-30\]/);
  });

  it('accurately spans functions with default = {}, multi-line signatures, and inline union return types', async () => {
    const res = await outlineTool.handler({ path: 'src/complex.ts' }, workspaceDir);
    assert.equal(res.isError, undefined);
    const out = textOf(res);
    assert.match(out, /function findBraceBlockEnd\(\.\.\.\) \[5-20\]/);
    assert.match(out, /class AlphaRunner \[22-28\]/);
    assert.match(out, /  method run\(\.\.\.\) \[23-27\]/);
    assert.match(out, /class BetaRunner \[30-34\]/);
    assert.match(out, /  method run\(label: string\) \[31-33\]/);
  });
});

describe('batch_read tool', () => {
  it('reads multiple files via structured files and shorthand specs', async () => {
    const res = await readRangesTool.handler(
      {
        files: [
          { path: 'src/sample.ts', ranges: [[1, 3], [32, 34]] },
        ],
        specs: ['scripts/app.py:1-3,11-12'],
      },
      workspaceDir,
    );

    assert.equal(res.isError, undefined);
    const out = textOf(res);
    assert.match(out, /=== src\/sample\.ts:1-3 \(of 34 lines\) ===/);
    assert.match(out, /1 \| export interface UserProfile \{/);
    assert.match(out, /32 \| export function formatUser/);
    assert.match(out, /=== scripts\/app\.py:1-3 \(of 12 lines\) ===/);
    assert.match(out, /1 \| class WorkerPool:/);
    assert.match(out, /11 \| def helper_func\(x: int\) -> int:/);
  });

  it('handles binary files, out-of-bounds ranges, output capping, and path traversal', async () => {
    const binAndOob = await readRangesTool.handler(
      {
        files: [
          { path: 'assets/blob.bin', ranges: [[1, 5]] },
          { path: 'config/settings.json', ranges: [[6, 50], [100, 110]] },
        ],
      },
      workspaceDir,
    );

    assert.equal(binAndOob.isError, undefined);
    const out = textOf(binAndOob);
    assert.match(out, /binary file skipped/i);
    assert.match(out, /clamped to 6-8 of 8/);
    assert.match(out, /out of bounds: requested start line 100 > total lines 8/);

    const capped = await readRangesTool.handler(
      {
        specs: ['src/sample.ts:1-34'],
        maxChars: 200,
      },
      workspaceDir,
    );
    assert.equal(capped.isError, undefined);
    assert.ok(textOf(capped).length <= 200, `got ${textOf(capped).length}`);
    // A cut range ends at a line boundary and names exactly where to resume.
    assert.match(textOf(capped), /read next with specs: \["src\/sample\.ts:\d+-34"\]/);

    const traversal = await readRangesTool.handler(
      { specs: ['../outside/secret.txt:1-5'] },
      workspaceDir,
    );
    assert.equal(traversal.isError, true);
    assert.match(textOf(traversal), /escapes workspace boundary/i);
  });

  it('supports single-spec and path/startLine/endLine shorthands', async () => {
    const specRes = await readRangesTool.handler(
      { spec: 'src/sample.ts:1-4' },
      workspaceDir,
    );
    assert.equal(specRes.isError, undefined);
    assert.match(textOf(specRes), /1 \| export interface UserProfile \{/);

    const lineRes = await readRangesTool.handler(
      { path: 'src/sample.ts', startLine: 13, endLine: 17 },
      workspaceDir,
    );
    assert.equal(lineRes.isError, undefined);
    assert.match(textOf(lineRes), /15 \| export const makeGreeting/);
  });

  it('resolves symbols cleanly, reports ambiguity, and suggests closest symbols when missing', async () => {
    const singleRes = await readRangesTool.handler(
      {
        files: [
          {
            path: 'src/complex.ts',
            symbols: ['findBraceBlockEnd', 'AlphaRunner.run'],
            ranges: [[1, 3]],
          },
        ],
      },
      workspaceDir,
    );
    assert.equal(singleRes.isError, undefined);
    const out = textOf(singleRes);
    assert.match(out, /=== src\/complex\.ts:5-20 \(of 45 lines\) \(function findBraceBlockEnd\) ===/);
    assert.match(out, /20 \| \}/);
    assert.match(out, /=== src\/complex\.ts:23-27 \(of 45 lines\) \(method AlphaRunner\.run\) ===/);
    assert.match(out, /26 \|     return config\.dry \? 0 : 1;/);
    assert.match(out, /=== src\/complex\.ts:1-3 \(of 45 lines\) ===/);

    const ambigAndMissing = await readRangesTool.handler(
      {
        path: 'src/complex.ts',
        symbols: ['run', 'findBraceBlokEnd'],
      },
      workspaceDir,
    );
    assert.equal(ambigAndMissing.isError, undefined);
    const errOut = textOf(ambigAndMissing);
    assert.match(errOut, /\[ambiguous symbol "run": 2 matches — method AlphaRunner\.run \[23-27\], method BetaRunner\.run \[31-33\]/);
    assert.match(errOut, /\[symbol "findBraceBlokEnd" not found in src\/complex\.ts; closest: findBraceBlockEnd \[5-20\]/);

    const edgeOutline = await outlineTool.handler({ paths: ['src/complex.ts'] }, workspaceDir);
    assert.equal(edgeOutline.isError, undefined);
    const edgeOut = textOf(edgeOutline);
    assert.match(edgeOut, /const CONFIG \[36-41\]/);
    assert.match(edgeOut, /function makeChecker\(\) \[43-45\]/);

    const edgeRead = await readRangesTool.handler(
      {
        files: [
          { path: 'src/complex.ts', symbols: ['CONFIG', 'makeChecker'] },
          { path: 'docs/changelog-sample.md', symbols: ['v0.2.0'] },
        ],
      },
      workspaceDir,
    );
    assert.equal(edgeRead.isError, undefined);
    const edgeReadOut = textOf(edgeRead);
    assert.match(edgeReadOut, /=== src\/complex\.ts:36-41 \(of 45 lines\) \(const CONFIG\) ===/);
    assert.match(edgeReadOut, /40 \|   extra: true,/);
    assert.match(edgeReadOut, /=== src\/complex\.ts:43-45 \(of 45 lines\) \(function makeChecker\) ===/);
    assert.match(edgeReadOut, /44 \|   return \(\) => \(\{ ok: true \}\);/);
    assert.match(edgeReadOut, /=== docs\/changelog-sample\.md:3-4 \(of 7 lines\) \(h2 Changelog\.v0\.2\.0\) ===/);
    assert.match(edgeReadOut, /Multi-harness release\./);

    const typedOutline = await outlineTool.handler({ paths: ['src/typed-arrows.ts'] }, workspaceDir);
    assert.equal(typedOutline.isError, undefined);
    assert.match(textOf(typedOutline), /function typedChecker\b.*\[1-3\]/);

    const typedRead = await readRangesTool.handler(
      { path: 'src/typed-arrows.ts', symbols: ['typedChecker'] },
      workspaceDir,
    );
    assert.equal(typedRead.isError, undefined);
    assert.match(textOf(typedRead), /=== src\/typed-arrows\.ts:1-3 \(of 3 lines\) \(function typedChecker\) ===/);
    assert.match(textOf(typedRead), /2 \|   return \{ ok: x > 0 \};/);
  });
});
