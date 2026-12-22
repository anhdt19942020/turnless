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
let parseFileOutline;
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
  parseFileOutline = outlineMod.parseFileOutline;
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

// Shared fixtures so the TS/JS outline suite can run without depending on earlier suites.
const SHARED_OUTLINE_FIXTURES = {
  'src/scopes.ts': [
    'function outer(value: number): { ok: boolean } {',
    '  const pattern = /^\\.\\//;',
    '  const ratio = value / 2; // division',
    '  const text = "} // not a comment";',
    '  /* function fake() {',
    '  } */',
    '  function inner() {',
    '    return pattern.test(text);',
    '  }',
    '  [1].map((x) => {',
    '    return x + ratio;',
    '  });',
    '  return { ok: inner() };',
    '}',
    'function next() {',
    '  return 2;',
    '}',
    'class Example {',
    '  run(value: string): string;',
    '  run(value: number): number;',
    '  run(value: string | number): string | number {',
    '    return value;',
    '  }',
    '}',
    'function first() {} function second() {}',
    'function withCallback() { return [1].map(x => x); }',
  ],
  'src/round2-regressions.ts': [
    'export const ROUTING = `${PREFIX} first`',
    '  + " second"',
    '  + " third";',
    'export const sql = () => `',
    '  SELECT *',
    '`;',
    'export function makeKey(id: string): `prefix:${string}` {',
    '  return `prefix:${id}`;',
    '}',
    'export const resolveMode = (flag: boolean) =>',
    '  flag',
    '    ? "fast"',
    '    : "safe";',
    'export const getHost = (env: { HOST?: string }) =>',
    '  env.HOST',
    '    ?? "localhost";',
    'export const compute = (x: number) =>',
    '  // explain why',
    '  x + 1;',
    'export function flatten<T extends Array<string>>(items: T): string[] {',
    '  return items;',
    '}',
    'export function transform<',
    '  TInput,',
    '  TOutput,',
    '>(input: TInput): TOutput {',
    '  return input as unknown as TOutput;',
    '}',
    'export type ReturnOf<F extends (...args: unknown[]) => unknown> = F;',
    'export const wrappedArrow =',
    '  (input: string): string => {',
    '    return input.trim();',
    '  };',
    'export const processAll = (items: string[]) => items.map((x) => {',
    '  return "exprCbMarker" + x;',
    '});',
    'const inlineExprCb = () => [1].map((x) => "inlineExprMarker" + x);',
    'class Widgets {',
    '  findAll<T extends Record<string, unknown>>(filter: T): T[] {',
    '    return [filter];',
    '  }',
    '  onClick = (items: string[]) => { items.forEach((x) => {',
    '    return "fieldCbMarker" + x;',
    '  }); };',
    '  inlineField = () => [1].map((x) => "fieldInlineMarker" + x);',
    '}',
    'let typedOnly: (',
    '  err: Error,',
    ') => {',
    '  ok: boolean;',
    '};',
    'const { cb }: { cb: (x: string) => { ok: boolean } } = getOpts();',
    'function hostObjMethod() {',
    '  const pi = {',
    '    on(name: string, handler: (e: unknown, ctx: unknown) => Promise<unknown> | unknown) {',
    '      return "ompHandlerMarker" + name + String(handler);',
    '    },',
    '  };',
    '  return pi;',
    '}',
    'class A {',
    '  dupRun() { return 1; }',
    '} class B {',
    '  dupRun() { return 2; }',
    '}',
    'class OneLiner { dupFoo() { return 1; } }',
    'class Standard {',
    '  dupFoo() { return 2; }',
    '}',
    'function leakFoo() {',
    '  return "leakFooBody";',
    '} function leakBar() { return 2; }',
    'function outerScope() {',
    '  function s1() { return 1; } function s2() {',
    '    return "insideS2Marker";',
    '  }',
    '}',
    'function headerOuter() { function headerDup() { return 1; }',
    '  return 2;',
    '}',
    'function headerDup() { return 999; }',
    'function typedParamHost(handler: (e: unknown, ctx: unknown) => Promise<unknown> | unknown) {',
    '  return "functionTypeParamMarker" + String(handler);',
    '}',
  ],
  'src/round3-regressions.ts': [
    'export function compileMatcher(regexes: RegExp[]) {',
    '  return (relPath: string): boolean => {',
    '    const normalized = relPath.replace(/\\\\/g, "/");',
    '    return regexes.some((re) => re.test(normalized));',
    '  };',
    '}',
    'export function runtimeCallbacks(flag: boolean, count: number, max: number, items: string[], policy: { satisfies: (fn: (x: string) => string) => void }) {',
    '  const map = { [ACTION]: (payload: unknown) => {',
    '    return "computedPropMarker" + String(payload);',
    '  } };',
    '  const fn = flag ? getDefault() : (x: string) => {',
    '    return "ternaryTopMarker" + x;',
    '  };',
    '  const execRes = execute(flag ? asyncFn : (x: string) => {',
    '    return "ternaryCallMarker" + x;',
    '  });',
    '  if (count < max) items.forEach((x) => {',
    '    console.log("relationalMarker", x);',
    '  });',
    '  policy.satisfies((x) => {',
    '    return "methodSatisfiesMarker" + x;',
    '  });',
    '  return { map, fn, execRes };',
    '}',
    'export class BaseRepo<T extends { id: string }> {',
    '  findById(id: string): T | null {',
    '    return null;',
    '  }',
    '}',
    'export interface Repository<T extends { id: string }> {',
    '  onError: (err: Error) => {',
    '    retry: boolean;',
    '  };',
    '}',
    'export type Handler<T extends { id: string }> =',
    '  (item: T) => {',
    '    ok: boolean;',
    '  };',
    'export const checkObj = (x: unknown) =>',
    '  typeof x === "object" && x !== null',
    '    ? { ok: true }',
    '    : { ok: false };',
    'export function ternaryCbHost(items: Array<{ ok: boolean }>) {',
    '  return items.map((x) =>',
    '    x.ok',
    '      ? { status: "ok" }',
    '      : { status: "ternaryObjCbMarker" }',
    '  );',
    '}',
    'export type Merged =',
    '  { a: string }',
    '  & { b: () => { ok: boolean } };',
    'export const typedHandler: (',
    '  req: unknown,',
    ') => Promise<void> = async (req) => {',
    '  return void req;',
    '};',
    'export class Controller {',
    '  handle: (',
    '    req: unknown,',
    '  ) => void = (req) => {',
    '    return void req;',
    '  };',
    '}',
    'export function destructHost(items: string[]) {',
    '  const {',
    '    first,',
    '  } = items.map((x) => {',
    '    return "insideDestructMapMarker" + x;',
    '  });',
    '  return first;',
    '}',
    'export class SemiService {',
    '  items: Array<string>',
    '  multi: Array<',
    '    string',
    '    | number>',
    '  findSemi() { return this.items; }',
    '}',
    'export class SemiOther {',
    '  findSemi() { return []; }',
    '}',
    'export type SemiItems = Array<string>',
    'export function afterSemiType() { return 1; }',
    'export const semiCast = (raw: unknown) => raw as Array<string>',
    'export function afterSemiCast() { return 2; }',
    '// line kept so the ranges below stay the same',
    '// line kept so the ranges below stay the same',
    'export class Policy {',
    '  readonly name = "default"',
    '  satisfies(input: unknown): boolean { return Boolean(input); }',
    '}',
    'export function templateAsiHost() {',
    '  return `${(() => {',
    '    const helper = () =>',
    '      2',
    '    const other = 3',
    '    return helper() + other // afterHelperMarker',
    '  })()}`',
    '}',
    'class InlineA {',
    '  dupInline() { return 1; }',
    '} class InlineB { dupInline() { return 2; } }',
    'function outerGeneric() { function innerGenericDup<T>(x: T) { return x; } }',
    'function innerGenericDup() { return 2; }',
    'class LeakClass {',
    '  runSafe() { return 1; }',
    '} function leakedAfterClass() { return 2; }',
    'class Earlier {',
    '  m() {}',
    '}',
    'function beforeSharedClass() {',
    '  return 1;',
    '} class SharedAfterEarlier {',
    '  runShared() { return 2; }',
    '}',
  ],
  'src/round4-regressions.ts': [
    'const { isSmall = count < max } = getOpts();',
    'export function wipedOutFn() {',
    '  return 1;',
    '}',
    'cache[n > 0 ? "a" : "b"] = 1;',
    'export function afterCache() {',
    '  return 2;',
    '}',
    'export function destructDefaultHost(opts: Record<string, unknown>) {',
    '  const {',
    '    onEvent = (x: string) => {',
    '      return "destructDefaultCbMarker" + x;',
    '    },',
    '  } = opts;',
    '  const { inlineCb = (x: string) => {',
    '    return "inlineDestructDefaultCbMarker" + x;',
    '  } } = opts;',
    '  return { onEvent, inlineCb };',
    '}',
    'export function definiteAssignHost() {',
    '  let matcher!: (',
    '    err: Error,',
    '  ) => {',
    '    ok: boolean;',
    '  };',
    '  return "afterDefiniteAssignMarker";',
    '}',
    'export function nestedTernaryHost(flag: boolean, count: number, max: number) {',
    '  execute(flag ? getDefault() : (x: string) => {',
    '    return "ternaryCallParensMarker" + x;',
    '  });',
    '  const obj = { fn: flag ? getDefault() : (x: string) => {',
    '    return "ternaryObjBraceMarker" + x;',
    '  } };',
    '  const arr = [flag ? getDefault() : (x: string) => {',
    '    return "ternaryArrBracketMarker" + x;',
    '  }];',
    '  const fn = flag ?',
    '    getDefault() : (x: string) => {',
    '      return "multilineTernaryMarker" + x;',
    '    };',
    '  const tpl = `${flag ? getDefault() : (x: string) => {',
    '    return "tplTernaryMarker" + x;',
    '  }}`;',
    '  run(count<max, (x: string) => {',
    '    return "tightLtArgMarker" + x;',
    '  });',
    '  const parenBranch = flag ? (a) : (b: string) => {',
    '    return "parenTernaryMarker" + b;',
    '  };',
    '  return { obj, arr, fn, tpl, parenBranch };',
    '}',
    'export const makeAsync = async (a: number): Promise<(b: number) => number> => {',
    '  const base = a + 1; // insideMakeAsyncMarker',
    '  return (b) => base + b;',
    '};',
    'export const curriedReturn = (a: number): (b: number) => number => {',
    '  const base = a + 2; // insideCurriedMarker',
    '  return (b) => base + b;',
    '};',
    'export class SemiFieldInit {',
    '  items = raw as Array<',
    '    string',
    '    | number>',
    '  findSemiInit() { return this.items; }',
    '}',
    'export class SemiFieldOther {',
    '  findSemiInit() { return []; }',
    '}',
    'export const semiCastMulti = (raw: unknown) => raw as Array<',
    '  string',
    '  | number>',
    'export function afterSemiCastMulti() { return 2; }',
    'export function loadSemi(id: string): Promise<',
    '  string>',
    'export function loadSemi(id: string | number): Promise<string> {',
    '  return Promise.resolve(String(id));',
    '}',
    'export type ExtractId<T> = T extends',
    '  { id: infer U }',
    '  ? U',
    '  : never;',
    'function stmtBeforeClose() {',
    '  return 1; } function sharedAfterStmt() { return 2; }',
    'function sharedAfterStmt() { return 999; }',
    'class OuterLeak {',
    '  inner() { return 1;',
    '  } } function afterDoubleClose() { return 2; }',
    'class NormalA {',
    '  dupHeaderMethod() { return 1; }',
    '}',
    'class HeaderLineClass { dupHeaderMethod() { return 2; }',
    '  otherMethod() { return 3; }',
    '}',
    'class StaticService {',
    '  earlierMethod() {',
    '    return 1;',
    '  }',
    '  static {',
    '    function initHelper() {',
    '      return "insideInitHelperMarker";',
    '    }',
    '    initHelper();',
    '  }',
    '}',
    'export function defaultParamCb(cb = () => {',
    '  return "defaultParamCbMarker";',
    '}) {',
    '  return cb();',
    '}',
  ],
};

describe('batch_outline tool', () => {
  it('ignores declarations and arrows in comments and literals without hiding real barriers', () => {
    const lines = [
      'function outer(value: number | null) { // function fake() {}',
      '  const ratio = value! / 2;',
      '  const marker = "=> function fake() {}";',
      '  const pattern = /=> function fake\\(\\)/;',
      '  /* => function fake() {}',
      '     function anotherFake() {} */',
      '  return ratio;',
      '}',
      'function next() {',
      '  return 2;',
      '}',
      'function first() {} function second() {}',
      '[1].map((x) => {',
      '  return x;',
      '});',
    ];
    const entries = parseFileOutline('lexical.ts', lines.join('\n'), lines).entries;
    assert.deepEqual(entries.map(({ kind, name, startLine, endLine }) => [kind, name.replace(/\(.*/, ''), startLine, endLine]), [
      ['function', 'outer', 1, 8],
      ['function', 'next', 9, 11],
      ['ambiguous', 'first', 12, 12],
      ['ambiguous', 'second', 12, 12],
      ['anonymous', '', 13, 15],
    ]);
  });
  it('preserves postfix division boundaries and refuses shared-line symbols', async () => {
    const lines = [
      'function ratio(value: number) {',
      '  const first = value++ / 2;',
      '  const second = value-- / 2;',
      '  return first + second;',
      '}',
      'function next() { return 2; }',
      'const first = () => 1; const second = function () { return marker; };',
      'function parse(value: string): string; function parse(value: number): number;',
      'function parse(value: string | number) { return value; }',
    ];
    const text = lines.join('\n');
    fs.writeFileSync(path.join(workspaceDir, 'src/postfix-overloads.ts'), text);
    const entries = parseFileOutline('src/postfix-overloads.ts', text, lines).entries;
    assert.ok(entries.some((entry) => entry.name.startsWith('ratio(') && entry.endLine === 5));
    assert.ok(entries.some((entry) => entry.kind === 'ambiguous' && entry.startLine === 7));
    const read = await readRangesTool.handler({ path: 'src/postfix-overloads.ts', symbols: ['ratio', 'parse'] }, workspaceDir);
    assert.match(textOf(read), /postfix-overloads\.ts:1-5 .*function ratio/);
    assert.match(textOf(read), /ambiguous symbol "parse": 3 matches/);
    const search = await batchSearchTool.handler({ pattern: 'marker', path: 'src/postfix-overloads.ts', outputMode: 'symbols' }, workspaceDir);
    assert.match(textOf(search), /postfix-overloads\.ts:7 \[unclassified\]/);
  });

  it('keeps division, arrow expressions and generic declarations within their actual ranges', async () => {
    const lines = [
      'function outer(value: number) {',
      '  const one = value! / 2;',
      '  const two = value!! / 2;',
      '  const three = value!!! / 2;',
      '  functionally();',
      '  const pattern = /[}]/;',
      '  return three;',
      '}',
      'const count = ([1].map(x => x).length);',
      'const sum = () =>',
      '  1 +',
      '  2;',
      'const logical = (x: boolean) =>',
      '  x &&',
      '  true;',
      'function a<T>() {} function b<T>() { return marker; }',
      'function next() {',
      '  return 3;',
      '}',
    ];
    const text = lines.join('\n');
    fs.writeFileSync(path.join(workspaceDir, 'src/parser-regression.ts'), text);
    const entries = parseFileOutline('src/parser-regression.ts', text, lines).entries;
    const named = entries.filter((entry) => entry.kind === 'function');
    assert.deepEqual(named.map(({ name, startLine, endLine }) => [name.replace(/\(.*/, ''), startLine, endLine]), [
      ['outer', 1, 8],
      ['sum', 10, 12],
      ['logical', 13, 15],
      ['next', 17, 19],
    ]);
    assert.ok(entries.some((entry) => entry.kind === 'ambiguous' && entry.startLine === 16));
    const read = await readRangesTool.handler({ path: 'src/parser-regression.ts', symbols: ['outer', 'sum', 'next'] }, workspaceDir);
    const output = textOf(read);
    assert.match(output, /src\/parser-regression\.ts:1-8 .*function outer/);
    assert.match(output, /src\/parser-regression\.ts:10-12 .*function sum/);
    assert.match(output, /src\/parser-regression\.ts:17-19 .*function next/);
    assert.match(output, /2;/);
  });

  it('keeps keyword properties, typed same-line arrows and comments within safe ranges', async () => {
    const lines = [
      'function ratio(obj: { return: number; throw: number }) {',
      '  return obj.return / 2 + obj . throw / 2;',
      '}',
      'function next() { return 3; }',
      'const a: () => number = () => 1; const b: () => number = () => marker;',
      'export const first = 1',
      '// comment',
      'export const second = 2',
      '/* another comment */',
      'export const third = 3',
    ];
    const text = lines.join('\n');
    fs.writeFileSync(path.join(workspaceDir, 'src/parser-boundaries.ts'), text);
    const entries = parseFileOutline('src/parser-boundaries.ts', text, lines).entries;
    assert.deepEqual(entries.map(({ kind, name, startLine, endLine }) => [kind, name.replace(/\(.*/, ''), startLine, endLine]), [
      ['function', 'ratio', 1, 3],
      ['function', 'next', 4, 4],
      ['ambiguous', 'a', 5, 5],
      ['ambiguous', 'b', 5, 5],
      ['const', 'first', 6, 6],
      ['const', 'second', 8, 8],
      ['const', 'third', 10, 10],
    ]);
    const read = await readRangesTool.handler({ path: 'src/parser-boundaries.ts', symbols: ['ratio', 'first', 'second'] }, workspaceDir);
    const output = textOf(read);
    assert.match(output, /src\/parser-boundaries\.ts:1-3 .*function ratio/);
    assert.match(output, /src\/parser-boundaries\.ts:6(?:-6)? .*const first/);
    assert.match(output, /src\/parser-boundaries\.ts:8(?:-8)? .*const second/);
    const search = await batchSearchTool.handler({ pattern: 'marker', path: 'src/parser-boundaries.ts', outputMode: 'symbols', sortBy: 'mtime' }, workspaceDir);
    assert.match(textOf(search), /parser-boundaries\.ts:5 \[unclassified\]/);
  });

  it('isolates regex literals, nested scopes, overloads and unsafe same-line definitions', async () => {
    const lines = SHARED_OUTLINE_FIXTURES['src/scopes.ts'];
    const text = lines.join('\n');
    fs.writeFileSync(path.join(workspaceDir, 'src/scopes.ts'), text);
    const entries = parseFileOutline('src/scopes.ts', text, lines).entries;
    assert.deepEqual(entries.map(({ kind, name, startLine, endLine, depth }) => [kind, name.replace(/\(.*/, ''), startLine, endLine, depth]), [
      ['function', 'outer', 1, 14, 0],
      ['function', 'inner', 7, 9, 1],
      ['anonymous', '', 10, 12, 1],
      ['function', 'next', 15, 17, 0],
      ['class', 'Example', 18, 24, 0],
      ['method', 'run', 19, 19, 1],
      ['method', 'run', 20, 20, 1],
      ['method', 'run', 21, 23, 1],
      ['ambiguous', 'first', 25, 25, 0],
      ['ambiguous', 'second', 25, 25, 0],
      ['function', 'withCallback', 26, 26, 0],
      ['anonymous', '', 26, 26, 1],
    ]);
    const read = await readRangesTool.handler({ path: 'src/scopes.ts', symbols: ['outer.inner', 'next', 'Example.run'] }, workspaceDir);
    const output = textOf(read);
    assert.match(output, /src\/scopes\.ts:7-9 .*function outer\.inner/);
    assert.match(output, /src\/scopes\.ts:15-17 .*function next/);
    assert.match(output, /ambiguous symbol "Example\.run": 3 matches/);
    assert.doesNotMatch(output, /function fake/);
  });

  it('ends the source search function before the next definition', () => {
    const source = fs.readFileSync(path.join(repoRoot, 'src/tools/batch-search.ts'), 'utf8');
    const lines = source.split(/\r?\n/);
    const entries = parseFileOutline('src/tools/batch-search.ts', source, lines).entries;
    const search = entries.find((entry) => entry.name.startsWith('tryRgSearch('));
    const format = entries.find((entry) => entry.name.startsWith('formatRgContentLine('));
    assert.ok(search && format);
    assert.equal(lines[search.endLine - 1], '}');
    assert.ok(search.endLine < format.startLine);
    assert.equal(lines[format.endLine - 1], '}');
  });

  it('hides internal barrier entries from batch_outline and ignores catch/type-arrow false barriers', async () => {
    const lines = [
      'function handleErrors(input: string) {',
      '  let matcher: (value: string) => boolean;',
      '  const check: (value: string) => boolean = Boolean;',
      '  try {',
      '    matcher = check;',
      '    return [input].filter((x) => matcher(x));',
      '  } catch (err) {',
      '    return err ? "catchMarker" : "";',
      '  }',
      '}',
      'function a() {} function b() {}',
    ];
    fs.writeFileSync(path.join(workspaceDir, 'src/outline-clean.ts'), `${lines.join('\n')}\n`);
    const outline = textOf(await outlineTool.handler({ path: 'src/outline-clean.ts' }, workspaceDir));
    assert.match(outline, /function handleErrors\(input: string\) \[1-10\]/);
    assert.doesNotMatch(outline, /\b(?:anonymous|ambiguous)\b/);
    const search = textOf(await batchSearchTool.handler({
      queries: [
        { pattern: 'matcher: (value', path: 'src/outline-clean.ts', outputMode: 'symbols', sortBy: 'mtime' },
        { pattern: 'catch (err)', path: 'src/outline-clean.ts', outputMode: 'symbols', sortBy: 'mtime' },
      ],
    }, workspaceDir));
    assert.match(search, /outline-clean\.ts:1-10 handleErrors <- 2/);
    assert.match(search, /outline-clean\.ts:1-10 handleErrors <- 7/);
  });

  it('handles template interpolations, tricky regex contexts, complex arrows, predicates, and shared-line ambiguity', async () => {
    const lines = [
      'function hasBacktick(s: string) {',
      '  return `check: ${s.includes("`")}`;',
      '}',
      'function regexEdges(s: string, x: number, y: number) {',
      '  if (!s) {',
      '    return false;',
      '  }',
      '  /^[a-z]+{$/.test(s);',
      '  if (s) /foo{/.test(s);',
      '  else /bar{/.test(s);',
      '  const ratio = x',
      '    / y; /*',
      'function fakeCommented() {}',
      '*/',
      '  return /* c */ !/baz{/.test(s) && Boolean(ratio);',
      '}',
      'function condCallback(items: string[]) {',
      '  if (items.some((a) => a.length > 0)) {',
      '    return "condMarker";',
      '  }',
      '  run(() => { return 1; }, () => {',
      '    return "secondCbMarker";',
      '  });',
      '  return "";',
      '}',
      'export function runWithRetry(',
      '  fn: () => Promise<void>,',
      '  onError: (err: Error) => void,',
      '): (input: string) => boolean {',
      '  return () => Boolean(fn && onError && "retryMarker");',
      '}',
      'export const parseItem = (raw: string): { id: string; ok: boolean } => {',
      '  return { id: raw, ok: true };',
      '};',
      'export const flatten = <T extends Array<string>>(items: T): string[] => {',
      '  return items;',
      '};',
      'export function isOk(x: unknown): x is { ok: boolean } {',
      '  return Boolean(x);',
      '}',
      'const sum = () =>',
      '  1 + // add one',
      '  2;',
      'export const valA = value! // todo:',
      'export const valB = count++',
      'export const valC = 3',
      'const label = "hello"',
      '(x: number) => x + 1',
      'class Bus {',
      '  static { init(); }',
      '  subscribe(cb: () => void): { off: () => void } {',
      '    return { off: cb };',
      '  }',
      '  onClick = (e: Event) => {',
      '    return e;',
      '  };',
      '  client =',
      '    createClient({',
      '      a: 1,',
      '    });',
      '  foo(sep = ")") { return sep; }',
      '}',
      'function first() { return 1; } function second() { return 2; }',
      'function helper() { function first() { return 999; } }',
    ];
    const rel = 'src/adversarial-ts.ts';
    fs.writeFileSync(path.join(workspaceDir, rel), `${lines.join('\n')}\n`);

    const outline = textOf(await outlineTool.handler({ path: rel }, workspaceDir));
    assert.match(outline, /function hasBacktick\(s: string\) \[1-3\]/);
    assert.match(outline, /function regexEdges\(s: string, x: number, y: number\) \[4-16\]/);
    assert.doesNotMatch(outline, /fakeCommented/);
    assert.match(outline, /function condCallback\(items: string\[\]\) \[17-25\]/);
    assert.match(outline, /function runWithRetry\(\.\.\.\) \[26-31\]/);
    assert.match(outline, /function parseItem \[32-34\]/);
    assert.match(outline, /function flatten \[35-37\]/);
    assert.match(outline, /function isOk\(x: unknown\) \[38-40\]/);
    assert.match(outline, /function sum \[41-43\]/);
    assert.match(outline, /const valA \[44-44\]/);
    assert.match(outline, /const valB \[45-45\]/);
    assert.match(outline, /const valC \[46-46\]/);
    assert.doesNotMatch(outline, /function label/);
    assert.match(outline, /  method subscribe\(cb: \(\) => void\) \[51-53\]/);
    assert.match(outline, /  method onClick \[54-56\]/);
    assert.match(outline, /  method foo\(sep = "\)"\) \[61-61\]/);
    assert.doesNotMatch(outline, /createClient|init\(/);

    const search = textOf(await batchSearchTool.handler({
      queries: [
        { pattern: 'condMarker', path: rel, outputMode: 'symbols', sortBy: 'mtime' },
        { pattern: 'secondCbMarker', path: rel, outputMode: 'symbols', sortBy: 'mtime' },
        { pattern: 'off: cb', path: rel, outputMode: 'symbols', sortBy: 'mtime' },
      ],
    }, workspaceDir));
    assert.match(search, /adversarial-ts\.ts:17-25 condCallback <- 19/);
    assert.match(search, /adversarial-ts\.ts:22 \[unclassified\]/);
    assert.match(search, /adversarial-ts\.ts:51-53 Bus\.subscribe <- 52/);

    // Reading duplicate symbol where one definition shares a line MUST report ambiguity, never silently return helper.first.
    const readDup = textOf(await readRangesTool.handler({ path: rel, symbols: ['first', 'second'] }, workspaceDir));
    assert.match(readDup, /ambiguous symbol "first": 2 matches/);
    assert.doesNotMatch(readDup, /return 999/);
    assert.match(readDup, /ambiguous symbol "second": shares line 63/);
  });

  it('deduplicates closest symbol suggestions for same-line overloads and indents visible outline cleanly', async () => {
    const rel = 'src/overload-suggest.ts';
    fs.writeFileSync(path.join(workspaceDir, rel), [
      'function parse(a: string): string; function parse(a: number): number;',
      'function outer() {',
      '  items.map(() => {',
      '    function inner() {',
      '      return 1;',
      '    }',
      '    return inner();',
      '  });',
      '}',
    ].join('\n'));
    const read = textOf(await readRangesTool.handler({ path: rel, symbols: ['pars'] }, workspaceDir));
    const matches = read.match(/parse \[1-1\]/g) ?? [];
    assert.equal(matches.length, 1);
    const outline = textOf(await outlineTool.handler({ path: rel }, workspaceDir));
    assert.match(outline, /^function outer\(\) \[2-9\]\n  function inner\(\) \[4-6\]$/m);
  });

  it('handles multiline templates, ternary/nullish/comment continuations, nested generics, wrapped arrows, and shared-line classes', async () => {
    const rel = 'src/round2-regressions.ts';
    fs.writeFileSync(path.join(workspaceDir, rel), SHARED_OUTLINE_FIXTURES[rel].join('\n'));

    const outline = textOf(await outlineTool.handler({ path: rel }, workspaceDir));
    assert.match(outline, /const ROUTING \[1-3\]/);
    assert.match(outline, /function sql \[4-6\]/);
    assert.match(outline, /function makeKey\(id: string\) \[7-9\]/);
    assert.match(outline, /function resolveMode \[10-13\]/);
    assert.match(outline, /function getHost \[14-16\]/);
    assert.match(outline, /function compute \[17-19\]/);
    assert.match(outline, /function flatten\(items: T\) \[20-22\]/);
    assert.match(outline, /function transform\(\.\.\.\) \[23-28\]/);
    assert.match(outline, /type ReturnOf \[29-29\]/);
    assert.match(outline, /function wrappedArrow \[30-33\]/);
    assert.match(outline, /  method findAll\(filter: T\) \[39-41\]/);

    const search = textOf(await batchSearchTool.handler({
      queries: [
        { pattern: 'exprCbMarker', path: rel, outputMode: 'symbols', sortBy: 'mtime' },
        { pattern: 'inlineExprMarker', path: rel, outputMode: 'symbols', sortBy: 'mtime' },
        { pattern: 'fieldCbMarker', path: rel, outputMode: 'symbols', sortBy: 'mtime' },
        { pattern: 'fieldInlineMarker', path: rel, outputMode: 'symbols', sortBy: 'mtime' },
        { pattern: 'ompHandlerMarker', path: rel, outputMode: 'symbols', sortBy: 'mtime' },
        { pattern: 'insideS2Marker', path: rel, outputMode: 'symbols', sortBy: 'mtime' },
        { pattern: 'leakFooBody', path: rel, outputMode: 'symbols', sortBy: 'mtime' },
        { pattern: 'functionTypeParamMarker', path: rel, outputMode: 'symbols', sortBy: 'mtime' },
      ],
    }, workspaceDir));
    assert.match(search, /round2-regressions\.ts:35 \[unclassified\]/);
    assert.match(search, /round2-regressions\.ts:37 \[unclassified\]/);
    assert.match(search, /round2-regressions\.ts:43 \[unclassified\]/);
    assert.match(search, /round2-regressions\.ts:45 \[unclassified\]/);
    assert.match(search, /round2-regressions\.ts:56 \[unclassified\]/);
    assert.match(search, /round2-regressions\.ts:82-84 typedParamHost <- 83/);
    assert.match(search, /round2-regressions\.ts:75 \[unclassified\]/);
    assert.match(search, /round2-regressions\.ts:71 \[unclassified\]/);

    const readAmbig = textOf(await readRangesTool.handler({
      path: rel,
      symbols: ['ROUTING', 'dupRun', 'dupFoo', 'leakFoo', 'headerDup'],
    }, workspaceDir));
    assert.match(readAmbig, /round2-regressions\.ts:1-3/);
    assert.match(readAmbig, /ambiguous symbol "dupRun": 2 matches/);
    assert.match(readAmbig, /ambiguous symbol "dupFoo": 2 matches/);
    assert.match(readAmbig, /ambiguous symbol "leakFoo": shares line 70/);
    assert.match(readAmbig, /ambiguous symbol "headerDup": 2 matches/);
  });

  it('handles Round 3 arrow return types, generic object constraints, multiline typed assignments, semi-less generics/JSX, and inline classes', async () => {
    const rel = 'src/round3-regressions.ts';
    fs.writeFileSync(path.join(workspaceDir, rel), SHARED_OUTLINE_FIXTURES[rel].join('\n'));

    const outline = textOf(await outlineTool.handler({ path: rel }, workspaceDir));
    assert.match(outline, /class BaseRepo \[25-29\]\n  method findById\(id: string\) \[26-28\]/);
    assert.match(outline, /interface Repository \[30-34\]/);
    assert.match(outline, /type Handler \[35-38\]/);
    assert.match(outline, /function checkObj \[39-42\]/);
    assert.match(outline, /type Merged \[50-52\]/);
    assert.match(outline, /function typedHandler \[53-57\]/);
    assert.match(outline, /class Controller \[58-64\]\n  method handle \[59-63\]/);
    assert.match(outline, /class SemiService \[73-79\]\n  method findSemi\(\) \[78-78\]/);
    assert.match(outline, /type SemiItems \[83-83\]/);
    assert.match(outline, /function afterSemiType\(\) \[84-84\]/);
    assert.match(outline, /function semiCast \[85-85\]/);
    assert.match(outline, /function afterSemiCast\(\) \[86-86\]/);
    assert.match(outline, /class Policy \[89-92\]\n  method satisfies\(input: unknown\) \[91-91\]/);
    assert.match(outline, /^class Earlier \[109-111\]\n  method m\(\) \[110-110\]\nmethod runShared\(\) \[115-115\]$/m);

    const search = textOf(await batchSearchTool.handler({
      queries: [
        { pattern: 'relPath.replace', path: rel, outputMode: 'symbols', sortBy: 'mtime' },
        { pattern: 'computedPropMarker', path: rel, outputMode: 'symbols', sortBy: 'mtime' },
        { pattern: 'ternaryTopMarker', path: rel, outputMode: 'symbols', sortBy: 'mtime' },
        { pattern: 'ternaryCallMarker', path: rel, outputMode: 'symbols', sortBy: 'mtime' },
        { pattern: 'relationalMarker', path: rel, outputMode: 'symbols', sortBy: 'mtime' },
        { pattern: 'methodSatisfiesMarker', path: rel, outputMode: 'symbols', sortBy: 'mtime' },
        { pattern: 'ternaryObjCbMarker', path: rel, outputMode: 'symbols', sortBy: 'mtime' },
        { pattern: 'insideDestructMapMarker', path: rel, outputMode: 'symbols', sortBy: 'mtime' },
        { pattern: 'afterHelperMarker', path: rel, outputMode: 'symbols', sortBy: 'mtime' },
        { pattern: 'return 1; }', path: rel, outputMode: 'symbols', sortBy: 'mtime' },
      ],
    }, workspaceDir));
    assert.match(search, /round3-regressions\.ts:3 \[unclassified\]/);
    assert.match(search, /round3-regressions\.ts:9 \[unclassified\]/);
    assert.match(search, /round3-regressions\.ts:12 \[unclassified\]/);
    assert.match(search, /round3-regressions\.ts:15 \[unclassified\]/);
    assert.match(search, /round3-regressions\.ts:18 \[unclassified\]/);
    assert.match(search, /round3-regressions\.ts:21 \[unclassified\]/);
    assert.match(search, /round3-regressions\.ts:47 \[unclassified\]/);
    assert.match(search, /round3-regressions\.ts:69 \[unclassified\]/);
    assert.match(search, /round3-regressions\.ts:98 \[unclassified\]/);
    assert.match(search, /round3-regressions\.ts:107-107 LeakClass\.runSafe <- 107/);

    const readChecks = textOf(await readRangesTool.handler({
      path: rel,
      symbols: ['findSemi', 'dupInline', 'innerGenericDup', 'LeakClass', 'LeakClass.runSafe'],
    }, workspaceDir));
    assert.match(readChecks, /ambiguous symbol "findSemi": 2 matches/);
    assert.match(readChecks, /ambiguous symbol "dupInline": 2 matches/);
    assert.match(readChecks, /ambiguous symbol "innerGenericDup": 2 matches/);
    assert.match(readChecks, /ambiguous symbol "LeakClass": shares line 108/);
    assert.match(readChecks, /=== src\/round3-regressions\.ts:107-107 .* \(method LeakClass\.runSafe\) ===/);

    // Verify the live repo regression in src/tools/batch-search.ts stays unclassified without hardcoding line numbers.
    const liveSearch = textOf(await batchSearchTool.handler({
      queries: [{ pattern: 'relPath.replace', path: 'src/tools/batch-search.ts', outputMode: 'symbols', sortBy: 'mtime' }],
    }, repoRoot));
    assert.match(liveSearch, /src\/tools\/batch-search\.ts:\d+ \[unclassified\]/);
  });

  it('handles destructuring defaults, definite assignment, nested/multiline ternaries, function return types, multiline semi-less generics, header-line classes, and static blocks', async () => {
    const rel = 'src/round4-regressions.ts';
    fs.writeFileSync(path.join(workspaceDir, rel), SHARED_OUTLINE_FIXTURES[rel].join('\n'));

    const outline = textOf(await outlineTool.handler({ path: rel }, workspaceDir));
    assert.match(outline, /function wipedOutFn\(\) \[2-4\]/);
    assert.match(outline, /function afterCache\(\) \[6-8\]/);
    assert.match(outline, /function makeAsync \[53-56\]/);
    assert.match(outline, /function curriedReturn \[57-60\]/);
    assert.match(outline, /class SemiFieldInit \[61-66\]\n  method findSemiInit\(\) \[65-65\]/);
    assert.match(outline, /function semiCastMulti \[70-72\]/);
    assert.match(outline, /function afterSemiCastMulti\(\) \[73-73\]/);
    assert.match(outline, /function loadSemi\(id: string\) \[74-75\]/);
    assert.match(outline, /function loadSemi\(id: string \| number\) \[76-78\]/);
    assert.match(outline, /type ExtractId \[79-82\]/);
    assert.match(outline, /class HeaderLineClass \[92-94\]\n  method otherMethod\(\) \[93-93\]/);
    assert.match(outline, /class StaticService \[95-105\]\n  method earlierMethod\(\) \[96-98\]\n  function initHelper\(\) \[100-102\]/);

    const search = textOf(await batchSearchTool.handler({
      queries: [
        { pattern: 'destructDefaultCbMarker', path: rel, outputMode: 'symbols', sortBy: 'mtime' },
        { pattern: 'inlineDestructDefaultCbMarker', path: rel, outputMode: 'symbols', sortBy: 'mtime' },
        { pattern: 'ok: boolean;', path: rel, outputMode: 'symbols', sortBy: 'mtime' },
        { pattern: 'ternaryCallParensMarker', path: rel, outputMode: 'symbols', sortBy: 'mtime' },
        { pattern: 'ternaryObjBraceMarker', path: rel, outputMode: 'symbols', sortBy: 'mtime' },
        { pattern: 'ternaryArrBracketMarker', path: rel, outputMode: 'symbols', sortBy: 'mtime' },
        { pattern: 'multilineTernaryMarker', path: rel, outputMode: 'symbols', sortBy: 'mtime' },
        { pattern: 'tplTernaryMarker', path: rel, outputMode: 'symbols', sortBy: 'mtime' },
        { pattern: 'tightLtArgMarker', path: rel, outputMode: 'symbols', sortBy: 'mtime' },
        { pattern: 'parenTernaryMarker', path: rel, outputMode: 'symbols', sortBy: 'mtime' },
        { pattern: 'insideMakeAsyncMarker', path: rel, outputMode: 'symbols', sortBy: 'mtime' },
        { pattern: 'insideCurriedMarker', path: rel, outputMode: 'symbols', sortBy: 'mtime' },
        { pattern: 'insideInitHelperMarker', path: rel, outputMode: 'symbols', sortBy: 'mtime' },
        { pattern: 'defaultParamCbMarker', path: rel, outputMode: 'symbols', sortBy: 'mtime' },
      ],
    }, workspaceDir));
    assert.match(search, /round4-regressions\.ts:12 \[unclassified\]/);
    assert.match(search, /round4-regressions\.ts:16 \[unclassified\]/);
    assert.match(search, /round4-regressions\.ts:20-27 definiteAssignHost <- 24/);
    assert.match(search, /round4-regressions\.ts:30 \[unclassified\]/);
    assert.match(search, /round4-regressions\.ts:33 \[unclassified\]/);
    assert.match(search, /round4-regressions\.ts:36 \[unclassified\]/);
    assert.match(search, /round4-regressions\.ts:40 \[unclassified\]/);
    assert.match(search, /round4-regressions\.ts:43 \[unclassified\]/);
    assert.match(search, /round4-regressions\.ts:46 \[unclassified\]/);
    assert.match(search, /round4-regressions\.ts:49 \[unclassified\]/);
    assert.match(search, /round4-regressions\.ts:53-56 makeAsync <- 54/);
    assert.match(search, /round4-regressions\.ts:57-60 curriedReturn <- 58/);
    assert.match(search, /round4-regressions\.ts:100-102 StaticService\.initHelper <- 101/);
    assert.match(search, /round4-regressions\.ts:107 \[unclassified\]/);

    const readChecks = textOf(await readRangesTool.handler({
      path: rel,
      symbols: [
        'findSemiInit',
        'loadSemi',
        'stmtBeforeClose',
        'sharedAfterStmt',
        'afterDoubleClose',
        'dupHeaderMethod',
        'StaticService.initHelper',
      ],
    }, workspaceDir));
    assert.match(readChecks, /ambiguous symbol "findSemiInit": 2 matches/);
    assert.match(readChecks, /ambiguous symbol "loadSemi": 2 matches/);
    assert.match(readChecks, /ambiguous symbol "stmtBeforeClose": shares line 83/);
    assert.match(readChecks, /ambiguous symbol "sharedAfterStmt": 2 matches/);
    assert.match(readChecks, /ambiguous symbol "afterDoubleClose": shares line 88/);
    assert.doesNotMatch(readChecks, /OuterLeak\.afterDoubleClose/);
    assert.match(readChecks, /ambiguous symbol "dupHeaderMethod": 2 matches/);
    assert.match(readChecks, /=== src\/round4-regressions\.ts:100-102 .* \(function StaticService\.initHelper\) ===/);
  });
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

/** Unique key to `{ rel, text }` entries swept by the unfinished-file test. */
const outlineFixtures = new Map();

describe('TS/JS outline', () => {
  const NEXT = ['function next() {', '  return 1;', '}'];
  // CPU time, so that a busy machine does not fail these checks.
  const HOSTILE_LIMIT_MS = 5000;

  before(() => {
    for (const [rel, lines] of Object.entries(SHARED_OUTLINE_FIXTURES)) {
      const abs = path.join(workspaceDir, rel);
      if (!fs.existsSync(abs)) fs.writeFileSync(abs, lines.join('\n'));
    }
  });

  /** Keep every distinct variant under a unique key while preserving the real file extension. */
  function recordFixture(rel, text) {
    let key = rel;
    let seq = 2;
    while (outlineFixtures.has(key) && outlineFixtures.get(key).text !== text) {
      key = `${rel}#${seq++}`;
    }
    outlineFixtures.set(key, { rel, text });
  }

  function write(rel, lines) {
    const text = lines.join('\n');
    recordFixture(rel, text);
    fs.writeFileSync(path.join(workspaceDir, rel), text);
  }

  function parse(rel, text) {
    return parseFileOutline(rel, text, text.split(/\r?\n/)).entries;
  }

  /** Entries as `kind name start-end`, indented by depth. */
  function outlineOf(rel, lines) {
    write(rel, lines);
    return parse(rel, lines.join('\n')).map(({ kind, name, startLine, endLine, depth }) =>
      `${'  '.repeat(depth)}${kind} ${name ? `${name} ` : ''}${startLine}-${endLine}`);
  }

  /** `outputMode: "symbols"` location lines for one pattern. */
  async function locate(rel, pattern) {
    const text = textOf(await batchSearchTool.handler({
      queries: [{ pattern, path: rel, outputMode: 'symbols', sortBy: 'mtime' }],
    }, workspaceDir));
    return text.split('\n').filter((line) => line.startsWith(`${rel}:`)).map((line) => line.slice(rel.length + 1));
  }

  async function readSymbols(rel, symbols) {
    return textOf(await readRangesTool.handler({ path: rel, symbols }, workspaceDir));
  }

  function timedParse(rel, text) {
    const started = process.cpuUsage();
    const entries = parse(rel, text);
    const elapsed = process.cpuUsage(started).user / 1000;
    assert.ok(elapsed < HOSTILE_LIMIT_MS, `${rel} used ${Math.round(elapsed)} ms`);
    return entries;
  }

  it('lists every kind of class member under its own name', async () => {
    const rel = 'src/members.ts';
    assert.deepEqual(outlineOf(rel, [
      'export abstract class Members {',
      '  get x() { return this._x; }',
      '  set x(v) { this._x = v; }',
      '  static make() { return 1; }',
      '  private async load(): Promise<void> {',
      '    await this.loadMarker();',
      '  }',
      '  #secret() { return 1; }',
      '  *gen() { yield 1; }',
      '  async *stream() { yield 2; }',
      '  delete<T>(key: T) { return !key; }',
      '  catch(fn: () => void) { fn(); }',
      '  abstract must(): void',
      '  abstract also(a: string): void',
      '  handler = (e: Event): void => {',
      '    void e;',
      '  };',
      '  constructor(private readonly a: string) {',
      '    super();',
      '  }',
      '}',
    ]), [
      'class Members 1-21',
      '  method x() 2-2',
      '  method x(v) 3-3',
      '  method make() 4-4',
      '  method load() 5-7',
      '  method #secret() 8-8',
      '  method gen() 9-9',
      '  method stream() 10-10',
      '  method delete(key: T) 11-11',
      '  method catch(fn: () => void) 12-12',
      '  method must() 13-13',
      '  method also(a: string) 14-14',
      '  method handler 15-17',
      '  method constructor(private readonly a: string) 18-20',
    ]);
    assert.deepEqual(await locate(rel, 'loadMarker'), ['5-7 Members.load <- 6']);
    const read = await readSymbols(rel, ['Members.#secret', 'Members.catch', 'Members.x']);
    assert.match(read, /members\.ts:8-8 .*\(method Members\.#secret\)/);
    assert.match(read, /members\.ts:12-12 .*\(method Members\.catch\)/);
    assert.match(read, /ambiguous symbol "Members\.x": 2 matches/);
  });

  it('lists default exports, namespaces, class values and local types', async () => {
    assert.deepEqual(outlineOf('src/declarations.ts', [
      'export default function main() { return 1; }',
      'namespace Inner {',
      '  export function inNamespace() { return 1; }',
      '}',
      "declare module 'foo' {",
      '  function fromModule(): void;',
      '}',
      'export const Exported = class {',
      '  first() {',
      '    return 1;',
      '  }',
      '};',
      'const Local = class {',
      '  second() {',
      '    return "secondMarker";',
      '  }',
      '};',
      'export const one = 1, two = 2;',
      'function host() {',
      '  interface Shape { a: string }',
      '  return null as unknown as Shape;',
      '}',
    ]), [
      'function main() 1-1',
      'function inNamespace() 3-3',
      'function fromModule() 6-6',
      'const Exported 8-12',
      '  anonymous 8-12',
      '    method first() 9-11',
      'anonymous 13-17',
      '  method second() 14-16',
      'const one 18-18',
      'const two 18-18',
      'function host() 19-22',
      '  interface Shape 20-20',
    ]);
    assert.match(await readSymbols('src/declarations.ts', ['Exported.first']), /declarations\.ts:9-11 /);
    assert.deepEqual(await locate('src/declarations.ts', 'secondMarker'), ['14-16 second <- 15']);
    assert.deepEqual(outlineOf('src/default-class.ts', [
      'export default class {',
      '  run() { return 1; }',
      '}',
    ]), ['anonymous 1-3', '  method run() 2-2']);
    assert.deepEqual(outlineOf('src/default-named.ts', ['export default class Main {', '}']), ['class Main 1-2']);
  });

  it('keeps definitions after very long chains', () => {
    const chains = {
      'else if': `function f(a) {\n  if (a) {}\n${'  else if (a) { a; }\n'.repeat(20000)}}`,
      operands: `const sum = a${' + a'.repeat(20000)};`,
      calls: `const chain = a${'.m()'.repeat(20000)};`,
    };
    for (const [label, text] of Object.entries(chains)) {
      const start = text.split('\n').length + 1;
      const last = timedParse('src/chain.ts', `${text}\n${NEXT.join('\n')}`).at(-1);
      assert.deepEqual([label, last.name, last.startLine, last.endLine], [label, 'next()', start, start + 2]);
    }
  });

  it('reads `<`, `/` and `<<` as operators after an operand', () => {
    const body = [
      'function scale(a, b, eps, arr, max, n) {',
      '  let i = 0;',
      '  if (Math.abs(a - b) < eps / 2 && arr[i] < max / 2 && i++ < n / 2) {',
      // Backticks cross lines if `/` is misread as a regex start or if `if (...)` misses regex mode.
      '    return arr.with(0, 1) / 2 + `/`.length;',
      '  }',
      '  this.m = 1 <<i',
      '  next()',
      '}',
      ...NEXT,
      "if (next()) /re`x/.test('a');",
      'function last() {}',
    ];
    for (const rel of ['src/operators.js', 'src/operators.tsx']) {
      assert.deepEqual(outlineOf(rel, body), [
        'function scale(a, b, eps, arr, max, n) 1-8', 'function next() 9-11', 'function last() 13-13',
      ]);
    }
  });

  it('handles a byte order mark, a shebang, accented names, CRLF and an empty file', () => {
    assert.deepEqual(outlineOf('src/bom.ts', ['\ufefffunction first() {', '}', 'const café = () => 1;']), [
      'function first() 1-2', 'function café 3-3',
    ]);
    assert.deepEqual(outlineOf('src/tool.mjs', ["#!/usr/bin/env node 'it", ...NEXT]), ['function next() 2-4']);
    const crlf = ["const s = 'one \\", "function fake() {}';", ...NEXT].join('\r\n');
    assert.deepEqual(parse('src/crlf.ts', crlf).map((e) => [e.name, e.startLine, e.endLine]), [['next()', 3, 5]]);
    assert.deepEqual(parse('src/empty.ts', ''), []);
  });

  it('leaves only the callback line of a function unclassified', async () => {
    const rel = 'src/one-line-callback.ts';
    write(rel, [
      'function collect(items: Array<{ id: string }>) {',
      '  const ids = items.map((x) => x.id);',
      '  return "collectMarker" + ids;',
      '}',
      'function inline() { return [1].map((x) => "inlineMarker" + x); }',
    ]);
    assert.deepEqual(await locate(rel, 'items.map'), ['2 [unclassified]']);
    assert.deepEqual(await locate(rel, 'collectMarker'), ['1-4 collect <- 3']);
    assert.deepEqual(await locate(rel, 'inlineMarker'), ['5 [unclassified]']);
    const outline = textOf(await outlineTool.handler({ path: rel }, workspaceDir));
    assert.match(outline, /function inline\(\) \[5-5\]/);
    assert.match(await readSymbols(rel, ['inline']), /one-line-callback\.ts:5-5 .*\(function inline\)/);
  });

  it('follows nested templates and a regular expression after a block', () => {
    assert.deepEqual(outlineOf('src/templates.ts', [
      'function render(rows: string[][]) {',
      '  return `<ul>${rows.map((row) => `<li>${row.map((cell) => {',
      '    return `}${cell}{`;',
      '  })}</li>`)}</ul>`;',
      '}',
      'if (ready) {}',
      "/[`}]/.test('a');",
      ...NEXT,
    ]), ['function render(rows: string[][]) 1-5', '  anonymous 2-4', '    anonymous 2-4', 'function next() 8-10']);
  });

  it('reads JSX text, attributes, nested elements and fragments', async () => {
    const rel = 'src/view.tsx';
    assert.deepEqual(outlineOf(rel, [
      'export const EmptyJsx = () => <div />',
      'export function NextComponent() { return 3; }',
      'export function View({ items }: Props) {',
      "  const label = <>it's {items.length}</>;",
      '  return (',
      '    <Ctx.Provider value={{ a: 1 }}>',
      "      don't stop, see https://example.com or `this",
      '      <Select<Option, (a: string) => void> onChange={(v) => {',
      '        return "changeMarker" + v;',
      '      }} className="',
      '        multi line',
      '      " />',
      '      <img alt="C:\\" /* it\'s */ src="x" // don\'t',
      '      />',
      '      <Row icon=<b>it\'s</b> />',
      '      {label}',
      '    </Ctx.Provider>',
      '  );',
      '}',
      'export default <App/>',
      ...NEXT,
    ]), [
      'function EmptyJsx 1-1',
      'function NextComponent() 2-2',
      'function View({ items }: Props) 3-19',
      '  anonymous 8-10',
      'function next() 21-23',
    ]);
    assert.deepEqual(await locate(rel, 'changeMarker'), ['9 [unclassified]']);
    assert.deepEqual(await locate(rel, '{label}'), ['3-19 View <- 16']);
  });

  it('tells type parameters from JSX tags', () => {
    const cases = [
      [['interface Call { <T>(x: T): T; new <T>(x: T): Call }'], 'interface Call 1-1'],
      // Spanning two lines ensures `<T>` is tokenized as type parameters rather than a self-ending JSX tag.
      [['type Fn = <T>(x: T) =>', '  T;'], 'type Fn 1-2'],
      [['export const typed: { <T>(x: T): T } = identity;'], 'const typed 1-1'],
      [['const comma = <T,>(x: T) => x;'], 'function comma 1-1'],
      [['const constant = <const T,>(x: T) => x;'], 'function constant 1-1'],
      [['const bounded = <T extends U>(x: T) => x;'], 'function bounded 1-1'],
    ];
    for (const [lines, expected] of cases) {
      const nextStart = lines.length + 1;
      assert.deepEqual(
        outlineOf('src/generics.tsx', [...lines, ...NEXT]),
        [expected, `function next() ${nextStart}-${nextStart + 2}`],
        lines.join('\n'),
      );
    }
  });

  it('reads `<` as JSX or as a cast depending on the file extension', () => {
    // A backtick inside JSX text swallows `next()` when JSX is disabled; a declaration between `<b>` and `</b>` vanishes when JSX is enabled.
    const jsx = ['const label = () => <b>open ` text</b>;', ...NEXT];
    for (const ext of ['tsx', 'jsx', 'js', 'mjs', 'cjs']) {
      assert.deepEqual(outlineOf(`src/by-extension.${ext}`, jsx), ['function label 1-1', 'function next() 2-4'], ext);
    }
    const cast = ['const run = <b>cb;', 'function between() { return 0; }', "const quote = '</b>';", ...NEXT];
    for (const ext of ['ts', 'mts', 'cts']) {
      assert.deepEqual(
        outlineOf(`src/by-extension.${ext}`, cast),
        ['function between() 2-2', 'function next() 4-6'],
        ext,
      );
    }
  });

  it('never crosses a JSX element whose tags do not pair up', () => {
    assert.deepEqual(outlineOf('src/unpaired.tsx', ['function broken() {', '  return <a><a></a>;', '}', ...NEXT]), []);
    assert.deepEqual(outlineOf('src/unclosed.tsx', ['const x = <Missing>;', ...NEXT]), ['function next() 2-4']);
  });

  it('turns object literal members, extends arguments and decorator arguments into barriers', async () => {
    const rel = 'src/barriers.ts';
    assert.deepEqual(outlineOf(rel, [
      'function host() {',
      '  return {',
      '    a() {',
      '      return "methodMarker";',
      '    },',
      '    get b() { return 1; },',
      '    set b(v) { void v; },',
      "    'c'() { return 1; },",
      '  };',
      '}',
      '@Component({ make: () => 1 })',
      '@Lazy(() => {',
      '  return 2;',
      '})',
      'class Decorated extends mixin(() => {',
      '  return Base;',
      '}) {',
      '  @Prop({',
      '    type: () => String,',
      '  })',
      '  method(a: string) {',
      '    return a;',
      '  }',
      '}',
      'function local() {',
      '  class Inner {',
      '    [Symbol.iterator]() {',
      '      return "computedMarker";',
      '    }',
      '  }',
      '  return [Inner].map((item) => {',
      '    return [item].map((x) => {',
      '      return x;',
      '    }); });',
      '}',
    ]), [
      'function host() 1-10',
      '  anonymous 3-5',
      '  anonymous 6-6',
      '  anonymous 7-7',
      '  anonymous 8-8',
      'class Decorated 11-24',
      '  anonymous 11-11',
      '  anonymous 12-14',
      '  anonymous 15-17',
      '  method method(a: string) 18-23',
      '    anonymous 19-19',
      'function local() 25-35',
      '  class Inner 26-30',
      '    anonymous 27-29',
      '  anonymous 31-34',
      '    anonymous 32-34',
    ]);
    assert.deepEqual(await locate(rel, 'methodMarker'), ['4 [unclassified]']);
    assert.deepEqual(await locate(rel, 'computedMarker'), ['28 [unclassified]']);
    assert.deepEqual(await locate(rel, 'return a;'), ['18-23 Decorated.method <- 22']);
  });

  it('marks definitions that share a line with a callback or a surrounding header', async () => {
    const rel = 'src/shared-lines.ts';
    assert.deepEqual(outlineOf(rel, [
      'run(() => {',
      '  return 1;',
      '}); function afterCallback() {',
      '  return 2;',
      '}',
      'function beforeCallback() {',
      '  return 3;',
      '} run(() => {',
      '  return 4;',
      '});',
      'function outer(',
      '  a: string,',
      ') { function inner() {',
      '    return "innerMarker";',
      '  }',
      '  return "outerMarker" + a + inner();',
      '}',
      'function wraps() {',
      '  run(() => { function named() {',
      '    return "namedMarker";',
      '  }',
      '  named(); });',
      '  return "wrapsMarker";',
      '}',
      'class Closing {',
      '  method() {',
      '    return 5;',
      '  } }',
      'class Before {',
      '} class Both {',
      '  run() { return 6; }',
      '} class After {',
      '}',
    ]), [
      'anonymous 1-3',
      'ambiguous afterCallback 3-5',
      'ambiguous beforeCallback 6-8',
      'anonymous 8-10',
      'function outer(...) 11-17',
      '  ambiguous inner 13-15',
      'function wraps() 18-24',
      '  anonymous 19-22',
      '    ambiguous named 19-21',
      'class Closing 25-28',
      '  method method() 26-28',
      'ambiguous Before 30-30',
      'ambiguous Both 30-30',
      '  method run() 31-31',
      'ambiguous After 32-32',
    ]);
    assert.deepEqual(await locate(rel, 'innerMarker'), ['14 [unclassified]']);
    assert.deepEqual(await locate(rel, 'outerMarker'), ['11-17 outer <- 16']);
    assert.deepEqual(await locate(rel, 'namedMarker'), ['20 [unclassified]']);
    assert.deepEqual(await locate(rel, 'function named'), ['19 [unclassified]']);
    assert.deepEqual(await locate(rel, 'wrapsMarker'), ['18-24 wraps <- 23']);
    assert.deepEqual(await locate(rel, 'return 6;'), ['31-31 Both.run <- 31']);
    assert.match(await readSymbols(rel, ['Both.run']), /shared-lines\.ts:31-31 .*\(method Both\.run\)/);
  });

  it('keeps the class name of methods whose class shares its first line', async () => {
    const cases = [
      ['src/round2-regressions.ts', 'dupRun() { return 2; }', 'B.dupRun', '64-64'],
      ['src/round3-regressions.ts', 'runShared', 'SharedAfterEarlier.runShared', '115-115'],
    ];
    for (const [rel, pattern, name, range] of cases) {
      const line = range.split('-')[0];
      assert.deepEqual(await locate(rel, pattern), [`${range} ${name} <- ${line}`]);
      assert.ok((await readSymbols(rel, [name])).includes(`=== ${rel}:${range} `), name);
    }
  });

  it('covers a function whose header cannot be read with a barrier', async () => {
    const rel = 'src/unreadable.ts';
    assert.deepEqual(outlineOf(rel, [
      'function host() {',
      '  function badParams<T ! U>(a: T) {',
      '    return "badParamsMarker";',
      '  }',
      '  function badReturn(a: string): ! {',
      '    return "badReturnMarker";',
      '  }',
      '  return "hostMarker";',
      '}',
      ...NEXT,
    ]), ['function host() 1-9', '  anonymous 2-4', '  anonymous 5-7', 'function next() 10-12']);
    assert.deepEqual(await locate(rel, 'badParamsMarker'), ['3 [unclassified]']);
    assert.deepEqual(await locate(rel, 'badReturnMarker'), ['6 [unclassified]']);
    assert.deepEqual(await locate(rel, 'hostMarker'), ['1-9 host <- 8']);
  });

  it('drops definitions without a closing brace but keeps the ones after them', () => {
    for (const header of ['function open() {', 'class Open {', 'interface Open {', 'enum Open {', 'const open = () => {']) {
      assert.deepEqual(outlineOf('src/unfinished.ts', [header, ...NEXT]), ['function next() 2-4'], header);
    }
    assert.deepEqual(outlineOf('src/overloads.ts', ['function f(a: string): void;', 'function f(a: number): void', ...NEXT]), [
      'function f(a: string) 1-1', 'function f(a: number) 2-2', 'function next() 3-5',
    ]);
  });

  it('reads parenthesized return types, casts and conditional branches like TypeScript does', () => {
    assert.deepEqual(outlineOf('src/types.ts', [
      'export const subscribe = (cb: () => void): (() => void) => {',
      '  return cb;',
      '};',
      'export const Legacy = function () {',
      '  return 1;',
      '} as unknown as {',
      '  new (): object;',
      '};',
      'const picked = flag',
      '  ? (a)',
      '  : b => {',
      '    return b;',
      '  };',
      'const cache = new Map<string, number>',
      ...NEXT,
      'function cast(cb: unknown) {',
      '  const run = <() => void>cb;',
      '  return <{ on: (e: string) => void }>run;',
      '}',
    ]), [
      'function subscribe 1-3', 'const Legacy 4-8', '  anonymous 4-6', 'anonymous 11-13', 'function next() 15-17',
      'function cast(cb: unknown) 18-21',
    ]);
  });

  it('classifies at most ten files and reports the rest as incomplete', async () => {
    fs.mkdirSync(path.join(workspaceDir, 'many'), { recursive: true });
    for (let k = 0; k < 12; k++) {
      fs.writeFileSync(path.join(workspaceDir, `many/file${k}.ts`), `function f${k}() {\n  return "manyFilesMarker";\n}\n`);
    }
    const text = textOf(await batchSearchTool.handler({
      queries: [{ pattern: 'manyFilesMarker', path: 'many', outputMode: 'symbols' }],
      maxChars: 32000,
    }, workspaceDir));
    assert.equal((text.match(/^many\/file\d+\.ts:1-3 f\d+ <- 2$/gm) ?? []).length, 10);
    assert.match(text, /incomplete/i);
  });

  it('stays fast on hostile input and gives up on extreme nesting', () => {
    const fill = (part) => part.repeat(Math.ceil((64 * 1024) / part.length));
    timedParse('src/hostile.tsx', fill('<a b={k: '));
    timedParse('src/hostile.ts', fill('a<'));
    timedParse('src/hostile.ts', '{'.repeat(32 * 1024) + ')'.repeat(32 * 1024));
    timedParse('src/hostile.ts', fill('(a): X<\n'));
    timedParse('src/hostile.ts', fill('=/['));
    timedParse('src/hostile.ts', fill('class A<'));
    timedParse('src/hostile.ts', `const x = ${fill('a ? (b) : c => d ? ')}`);
    const unit = 'function f(a){return a.map((x)=>{return x+1})}';
    assert.equal(timedParse('src/one-line.js', unit.repeat(20000)).length, 40000);
    assert.deepEqual(timedParse('src/nested.ts', '('.repeat(100000) + ')'.repeat(100000)), []);
  });

  it('keeps no state between files', () => {
    const first = 'function a() {\n  return [1].map((x) => x);\n}';
    const before = parse('src/a.ts', first);
    parse('src/b.tsx', 'const x = <a b={`${(');
    assert.deepEqual(parse('src/a.ts', first), before);
  });

  it('keeps line numbers after an unfinished regular expression ending in a backslash', () => {
    assert.deepEqual(outlineOf('src/unfinished-regex.ts', ['const x = /\\', '/ + 1;', ...NEXT]), [
      'function next() 3-5',
    ]);
  });

  it('reads a concise arrow with a return type in a conditional true branch', () => {
    assert.deepEqual(outlineOf('src/ternary-concise-arrow.ts', [
      'function choose(flag: boolean) {',
      '  return flag',
      '    ? (x: number): number => x + 1',
      '    : (x: number): number => x - 1;',
      '}',
      'export const pick = flag',
      '  ? (x: number): number => x + 1',
      '  : (y: number) => y * 2;',
    ]), [
      'function choose(flag: boolean) 1-5', '  anonymous 3-3', '  anonymous 4-4',
      'const pick 6-8', '  anonymous 7-7', '  anonymous 8-8',
    ]);
  });

  it('reads template literal and negative numeric array return types', () => {
    assert.deepEqual(outlineOf('src/array-literal-returns.ts', [
      'function labels(): `a_${string}`[] {',
      '  return [];',
      '}',
      'function negs(): -1[] {',
      '  return [];',
      '}',
    ]), ['function labels() 1-3', 'function negs() 4-6']);
  });

  it('reads typeof with its operand on the next line in a return type', () => {
    assert.deepEqual(outlineOf('src/typeof-newline-return.ts', [
      'function getConfig(): typeof',
      '  defaultConfig {',
      '  return defaultConfig;',
      '}',
    ]), ['function getConfig() 1-4']);
  });

  it('ignores function type annotations in for-loop initializers', () => {
    assert.deepEqual(outlineOf('src/for-typed-init.ts', [
      'function loopHost() {',
      '  for (let cb: () => void = () => {',
      '    return;',
      '  }; false; ) {',
      '    break;',
      '  }',
      '}',
    ]), ['function loopHost() 1-7', '  anonymous 2-4']);
  });

  it('ignores function types in optional call type arguments', () => {
    assert.deepEqual(outlineOf('src/optional-call-type-args.ts', [
      'function optCall(fn?: <A, B>(n: number) => void) {',
      '  fn?.<(a: string) => void, number>(1);',
      '}',
    ]), ['function optCall(fn?: <A, B>(n: number) => void) 1-3']);
  });

  it('keeps callbacks inside parenthesized relational comparisons', () => {
    assert.deepEqual(outlineOf('src/relational-callback.ts', [
      'function compareCall(a: number, b: (fn: () => number) => number) {',
      '  return a < (b(() => {',
      '    return 1;',
      '  })) > (0);',
      '}',
    ]), ['function compareCall(a: number, b: (fn: () => number) => number) 1-5', '  anonymous 2-4']);
  });

  it('ends a bare yield before a following function declaration', () => {
    assert.deepEqual(outlineOf('src/bare-yield.ts', [
      'function* genHost() {',
      '  yield',
      '  function inner() {',
      '    return 1;',
      '  }',
      '  return inner();',
      '}',
    ]), ['function genHost() 1-7', '  function inner() 3-5']);
  });

  it('continues an optional keyword property call onto the next line', () => {
    assert.deepEqual(outlineOf('src/optional-keyword-call.ts', [
      'export const res = obj?.return',
      '  (1);',
    ]), ['const res 1-2']);
  });

  it('reads curried decorators on classes and methods', () => {
    assert.deepEqual(outlineOf('src/curried-decorators.ts', [
      '@dec(() => 1)(() => 2)',
      'class Curried {',
      '  @dec(() => 3)(() => 4)',
      '  run() {',
      '    return 0;',
      '  }',
      '}',
    ]), [
      'class Curried 1-7',
      '  anonymous 1-1',
      '  anonymous 1-1',
      '  method run() 3-6',
      '    anonymous 3-3',
      '    anonymous 3-3',
    ]);
  });

  it('lists using and await using function declarations', () => {
    assert.deepEqual(outlineOf('src/using-declarations.ts', [
      'async function resources() {',
      '  using fn = () => {',
      '    return 1;',
      '  };',
      '  await using asyncFn = () => {',
      '    return 2;',
      '  };',
      '  return fn() + asyncFn();',
      '}',
    ]), ['function resources() 1-9', '  function fn 2-4', '  function asyncFn 5-7']);
  });

  it('reads template types containing `>` inside JSX type arguments', () => {
    assert.deepEqual(outlineOf('src/jsx-template-type-arg.tsx', [
      'export function TagView() {',
      '  return <Box<`a>b`> onClick={() => {',
      '    return 1;',
      '  }} />;',
      '}',
    ]), ['function TagView() 1-5', '  anonymous 2-4']);
  });

  it('marks callbacks inside enum member initializers as barriers', async () => {
    const rel = 'src/enum-callback.ts';
    const lines = [
      'function enumHost() {',
      '  enum E {',
      '    A = (() => {',
      '      return "enumCbMarker";',
      '    })(),',
      '  }',
      '  return E.A;',
      '}',
    ];
    write(rel, lines);
    assert.deepEqual(
      parse(rel, lines.join('\n')).map(({ kind, name, startLine, endLine }) => [kind, name, startLine, endLine]),
      [['function', 'enumHost()', 1, 8], ['enum', 'E', 2, 6], ['anonymous', '', 3, 5]],
    );
    assert.deepEqual(await locate(rel, 'enumCbMarker'), ['4 [unclassified]']);
    assert.deepEqual(await locate(rel, 'return E.A;'), ['1-8 enumHost <- 7']);
  });

  it('reads import() types in class extends and implements clauses', () => {
    assert.deepEqual(outlineOf('src/import-heritage.ts', [
      "class ExtImport extends import('./x').Foo {",
      '  run() {',
      '    return 1;',
      '  }',
      '}',
      "class ImplImport implements import('./x').Bar {",
      '  run() {',
      '    return 2;',
      '  }',
      '}',
    ]), ['class ExtImport 1-5', '  method run() 2-4', 'class ImplImport 6-10', '  method run() 7-9']);
  });

  it('starts a class on its own line after a standalone abstract expression', () => {
    assert.deepEqual(outlineOf('src/standalone-abstract.ts', [
      'abstract',
      'class SplitAbstract {',
      '  run() {',
      '    return 1;',
      '  }',
      '}',
    ]), ['class SplitAbstract 2-6', '  method run() 3-5']);
  });

  it('handles escaped quotes in JSX generic string literal type arguments', () => {
    assert.deepEqual(outlineOf('src/jsx-escaped-quote-type.tsx', [
      'export function EscapedSingle() {',
      "  return <Box<'a\\'b'> onClick={() => {",
      '    return 1;',
      '  }} />;',
      '}',
      'export function EscapedDouble() {',
      '  return <Box<"a\\"b"> onClick={() => {',
      '    return 2;',
      '  }} />;',
      '}',
      ...NEXT,
    ]), [
      'function EscapedSingle() 1-5',
      '  anonymous 2-4',
      'function EscapedDouble() 6-10',
      '  anonymous 7-9',
      'function next() 11-13',
    ]);
  });

  it('handles nested template literals and comments in JSX template type arguments', () => {
    assert.deepEqual(outlineOf('src/jsx-nested-tpl-type.tsx', [
      'export function NestedTpl() {',
      '  return <Box<`a${`b}c`}`> onClick={() => {',
      '    return 1;',
      '  }} />;',
      '}',
      'export function CommentTpl() {',
      '  return <Box<`a${/* } ` */ string}b`> onClick={() => {',
      '    return 2;',
      '  }} />;',
      '}',
      ...NEXT,
    ]), [
      'function NestedTpl() 1-5',
      '  anonymous 2-4',
      'function CommentTpl() 6-10',
      '  anonymous 7-9',
      'function next() 11-13',
    ]);
  });

  it('reads multiline keyof annotations before an initializer', () => {
    assert.deepEqual(outlineOf('src/keyof-newline-init.ts', [
      'type Obj = { a: number };',
      'export const k: keyof',
      "  Obj = 'a';",
      'type Fn = () => number;',
      'export class KeyofField {',
      '  cb: keyof',
      '    Fn = () => {',
      '      return 1;',
      '    };',
      '}',
    ]), [
      'type Obj 1-1',
      'const k 2-3',
      'type Fn 4-4',
      'class KeyofField 5-10',
      '  method cb 6-9',
    ]);
  });

  it('reads multiline unique symbol return types and type aliases', () => {
    assert.deepEqual(outlineOf('src/unique-newline.ts', [
      'export function makeSym(): unique',
      '  symbol {',
      '  return Symbol() as any;',
      '}',
      'export type UniqueSym = unique',
      '  symbol;',
    ]), [
      'function makeSym() 1-4',
      'type UniqueSym 5-6',
    ]);
  });

  it('reads decorated class expressions and keeps their methods isolated', async () => {
    const rel = 'src/decorated-class-expr.ts';
    assert.deepEqual(outlineOf(rel, [
      'export function make() {',
      '  return @dec(() => 1) class {',
      '    m() {',
      '      return "decClassExprMarker";',
      '    }',
      '  };',
      '}',
      'export const Built = @dec(() => 2) class {',
      '  run() {',
      '    return 3;',
      '  }',
      '};',
    ]), [
      'function make() 1-7',
      '  anonymous 2-6',
      '    anonymous 2-2',
      '    method m() 3-5',
      'const Built 8-12',
      '  anonymous 8-12',
      '    anonymous 8-8',
      '    method run() 9-11',
    ]);
    assert.deepEqual(await locate(rel, 'decClassExprMarker'), ['3-5 make.m <- 4']);
  });

  it('does not read non-parameter expressions in nested conditionals as arrow headers', () => {
    assert.deepEqual(outlineOf('src/nested-conditional-arrow.ts', [
      'export function pick(o: boolean, c: boolean, fn: any, fb: any) {',
      '  const a = o',
      '    ? c',
      '      ? (1 + 2)',
      '      : b => {',
      '          return b;',
      '        }',
      '    : fb;',
      '  const d = o',
      '    ? c',
      '      ? (fn(() => {',
      '          return 1;',
      '        }))',
      '      : b => {',
      '          return b;',
      '        }',
      '    : fb;',
      '  return [a, d];',
      '}',
      'export const withGenericDefault = (m = new Map<string, number>()): number => {',
      '  return m.size;',
      '};',
    ]), [
      'function pick(o: boolean, c: boolean, fn: any, fb: any) 1-19',
      '  anonymous 5-7',
      '  anonymous 11-13',
      '  anonymous 14-16',
      'function withGenericDefault 20-22',
    ]);
  });

  it('recognizes generic arrow functions in TSX when comments precede the comma', () => {
    assert.deepEqual(outlineOf('src/tsx-generic-comment.tsx', [
      'export const first = <T /* c */,>(x: T) => {',
      '  return x;',
      '};',
      'const second = <T // c',
      ',>(x: T) => {',
      '  function inner() {',
      '    return x;',
      '  }',
      '  return inner();',
      '};',
    ]), [
      'function first 1-3',
      'function second 4-10',
      '  function inner() 6-8',
    ]);
  });

  it('keeps parenthesized arrow callbacks inside relational comparisons', () => {
    assert.deepEqual(outlineOf('src/relational-arrow-literal.ts', [
      'export function compareArrows(a: any, b: any) {',
      '  const x = a < (() => {',
      '    return 1;',
      '  }) >= b;',
      '  const y = a < (() => {',
      '    return 2;',
      '  }) > (0);',
      '  return [x, y];',
      '}',
    ]), [
      'function compareArrows(a: any, b: any) 1-9',
      '  anonymous 2-4',
      '  anonymous 5-7',
    ]);
  });

  it('allows keyword member names after dots in heritage clauses', () => {
    assert.deepEqual(outlineOf('src/heritage-keyword-member.ts', [
      "export interface ExtKw extends import('./x').return {",
      '  x: number;',
      '}',
      "export class ImplKw implements import('./x').function {",
      '  m() {',
      '    return 1;',
      '  }',
      '}',
    ]), [
      'interface ExtKw 1-3',
      'class ImplKw 4-8',
      '  method m() 5-7',
    ]);
  });

  it('treats line-broken TypeScript member modifiers as standalone fields', () => {
    assert.deepEqual(outlineOf('src/modifier-newline-field.ts', [
      'export class ModFields {',
      '  accessor',
      '  x = () => {',
      '    return 1;',
      '  };',
      '  readonly',
      '  y() {',
      '    return 2;',
      '  }',
      '}',
    ]), [
      'class ModFields 1-10',
      '  method x 3-5',
      '  method y() 7-9',
    ]);
  });

  it('lists using declarations whose binding name is a contextual keyword', () => {
    assert.deepEqual(outlineOf('src/using-contextual-name.ts', [
      'export function usingNames() {',
      '  using of = () => {',
      '    return 1;',
      '  };',
      '  using as = () => {',
      '    return 2;',
      '  };',
      '  return [of, as];',
      '}',
    ]), [
      'function usingNames() 1-9',
      '  function of 2-4',
      '  function as 5-7',
    ]);
  });

  it('keeps an extends method after a semicolon-less typed class field', () => {
    assert.deepEqual(outlineOf('src/extends-after-field.ts', [
      'export class FieldThenExtends {',
      '  x: string',
      '  extends(a) {',
      '    return a;',
      '  }',
      '}',
    ]), [
      'class FieldThenExtends 1-6',
      '  method extends(a) 3-5',
    ]);
  });

  it('handles whitespace after `</` in JSX closing tags', () => {
    assert.deepEqual(outlineOf('src/jsx-spaced-closing.tsx', [
      'export function SpacedClose() {',
      '  return <div>{() => {',
      '    return 1;',
      '  }}</ div>;',
      '}',
    ]), [
      'function SpacedClose() 1-5',
      '  anonymous 2-4',
    ]);
  });

  it('returns valid ranges for every unfinished version of the outline fixtures', () => {
    for (const [rel, lines] of Object.entries(SHARED_OUTLINE_FIXTURES)) {
      recordFixture(rel, lines.join('\n'));
    }
    assert.ok(outlineFixtures.size >= 20, `only ${outlineFixtures.size} fixtures`);
    for (const [key, { rel, text }] of outlineFixtures) {
      const started = process.cpuUsage();
      let lineStart = 0;
      for (const line of text.split('\n')) {
        for (const part of [0.25, 0.5, 0.75, 1]) {
          const cut = text.slice(0, lineStart + Math.floor(line.length * part));
          const lineCount = cut.split('\n').length;
          for (const { name, startLine, endLine } of parse(rel, cut)) {
            assert.ok(startLine >= 1 && startLine <= endLine && endLine <= lineCount, `${key}: ${name} ${startLine}-${endLine} of ${lineCount}`);
          }
        }
        lineStart += line.length + 1;
      }
      assert.ok(process.cpuUsage(started).user / 1000 < HOSTILE_LIMIT_MS, `${key} took too long`);
    }
  });
});
