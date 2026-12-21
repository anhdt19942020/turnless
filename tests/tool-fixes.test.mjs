import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const repoRoot = path.resolve(import.meta.dirname, '..');
const BIG_LOG_BYTES = 200 * 1024;
const TAIL_ERROR_LINE = 'FATAL_ERROR_AT_THE_END';

let tmpRoot = '';
let workspaceDir = '';
const mods = {};

function textOf(result) {
  return result.content.map((c) => c.text).join('\n');
}

function git(args) {
  execFileSync('git', args, { cwd: workspaceDir, stdio: 'ignore' });
}

// rg is optional on developer machines; TURNLESS_TEST_RG_DIR points at a directory holding a real rg binary.
function rgDirOnPath() {
  const extraDir = process.env.TURNLESS_TEST_RG_DIR;
  if (extraDir && fs.existsSync(extraDir)) {
    process.env.PATH = `${extraDir}${path.delimiter}${process.env.PATH}`;
  }
  try {
    execFileSync('rg', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const hasRg = rgDirOnPath();

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'turnless-tool-fixes-'));
  const compiledDir = path.join(tmpRoot, 'compiled');
  workspaceDir = path.join(tmpRoot, 'workspace');
  fs.mkdirSync(path.join(workspaceDir, 'src'), { recursive: true });

  const entries = {
    budget: 'src/core/budget.ts',
    process: 'src/core/process.ts',
    search: 'src/tools/batch-search.ts',
    read: 'src/tools/read-ranges.ts',
    outline: 'src/tools/outline.ts',
    check: 'src/tools/run-checks.ts',
    edit: 'src/tools/apply-edits.ts',
    server: 'src/mcp/create-server.ts',
    rules: 'src/rules/routing-rules.ts',
    snapshot: 'src/snapshot/snapshot.ts',
  };
  await esbuild.build({
    entryPoints: Object.fromEntries(Object.entries(entries).map(([k, v]) => [k, path.join(repoRoot, v)])),
    outdir: compiledDir,
    outExtension: { '.js': '.mjs' },
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    logLevel: 'silent',
  });
  for (const key of Object.keys(entries)) {
    mods[key] = await import(pathToFileURL(path.join(compiledDir, `${key}.mjs`)).href);
  }

  fs.writeFileSync(path.join(workspaceDir, 'src/paths.ts'), 'export const winPath = "C:\\\\Users\\\\dev\\\\file.txt";\n');
  fs.writeFileSync(path.join(workspaceDir, 'src/small.ts'), 'export const a = 1;\nexport const b = 2;\n');
  fs.writeFileSync(
    path.join(workspaceDir, 'src/big.ts'),
    Array.from({ length: 400 }, (_, i) => `export const value${i} = ${i}; // padding padding padding`).join('\n'),
  );
  fs.writeFileSync(path.join(workspaceDir, 'src/plain.ts'), '// only a comment\n');
  fs.writeFileSync(path.join(workspaceDir, 'notes.xyz'), 'some unknown format\n');
  fs.writeFileSync(
    path.join(workspaceDir, 'big-log.js'),
    // exitCode, not process.exit(): on Linux pipe writes are async and exit() would cut the 200 KiB write short.
    `process.stdout.write('x'.repeat(${BIG_LOG_BYTES}) + '\\n${TAIL_ERROR_LINE}\\n'); process.exitCode = 1;\n`,
  );

  git(['init', '-q']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test']);
  git(['add', '.']);
  git(['commit', '-q', '-m', 'fixture commit']);
  git(['remote', 'add', 'origin', 'https://someone:not-a-real-token@example.com/x.git']);
});

after(() => {
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('batch_search rg output', () => {
  it('keeps a partial long matching rg line visible', { skip: !hasRg && 'rg not available' }, async () => {
    const file = path.join(workspaceDir, 'src/long-rg.ts');
    fs.writeFileSync(file, `longRgMarker ${'x'.repeat(150 * 1024)}\n`);
    try {
      const out = textOf(await mods.search.batchSearchTool.handler({
        pattern: 'longRgMarker', path: 'src/long-rg.ts', outputMode: 'content',
      }, workspaceDir));
      assert.match(out, /long-rg\.ts:1: longRgMarker/);
      assert.doesNotMatch(out, /\(no matches\)/);
    } finally {
      fs.rmSync(file);
    }
  });

  it('finds symbols when matched content contains Unicode line separators', { skip: !hasRg && 'rg not available' }, async () => {
    const file = path.join(workspaceDir, 'src/unicode-separators.ts');
    fs.writeFileSync(file, 'function target() { return "unicodeMarker\u2028\u2029"; }\n');
    try {
      const out = textOf(await mods.search.batchSearchTool.handler({
        pattern: 'unicodeMarker', path: 'src/unicode-separators.ts', outputMode: 'symbols',
      }, workspaceDir));
      assert.match(out, /unicode-separators\.ts:1-1 target <- 1/);
      assert.doesNotMatch(out, /\(no matches\)/);
    } finally {
      fs.rmSync(file);
    }
  });

  it('does not attribute newline-bearing paths to another file', { skip: (!hasRg || process.platform === 'win32') && 'requires rg and POSIX filenames' }, async () => {
    const dir = path.join(workspaceDir, 'src/newline-path');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'prefix\nother.ts'), 'function actual() { return newlineMarker; }\n');
    fs.writeFileSync(path.join(dir, 'other.ts'), 'function unrelated() { return 0; }\n');
    try {
      const out = textOf(await mods.search.batchSearchTool.handler({
        pattern: 'newlineMarker', path: 'src/newline-path', outputMode: 'symbols',
      }, workspaceDir));
      assert.match(out, /incomplete.*queries: 1/);
      assert.doesNotMatch(out, /other\.ts:1-1 unrelated/);
    } finally {
      fs.rmSync(dir, { recursive: true });
    }
  });

  it('keeps backslashes in matched line content and normalizes only the path', { skip: !hasRg && 'rg not available' }, async () => {
    const res = await mods.search.batchSearchTool.handler(
      { queries: [{ pattern: 'winPath', path: 'src' }] },
      workspaceDir,
    );
    const out = textOf(res);
    assert.match(out, /src\/paths\.ts:1:/);
    assert.ok(out.includes('C:\\\\Users\\\\dev\\\\file.txt'), `content backslashes lost: ${out}`);
  });
});

describe('batch_search symbol locations', () => {
  const fixture = 'src/symbol-fixture.ts';
  const source = [
    'class First {',
    '  same() {',
    '    const marker = 1;',
    '    return marker;',
    '  }',
    '}',
    'class Second {',
    '  same() {',
    '    return marker;',
    '  }',
    '}',
    '// marker outside',
  ].join('\n');

  it('groups actual matches by definition and provides readable addresses on both backends', async () => {
    fs.writeFileSync(path.join(workspaceDir, fixture), source);
    for (const sortBy of ['path', 'mtime']) {
      const out = textOf(await mods.search.batchSearchTool.handler({ queries: [
        { pattern: 'marker', path: fixture, outputMode: 'symbols', sortBy },
        { pattern: 'return marker', path: fixture, outputMode: 'content', contextLines: 1, sortBy },
      ] }, workspaceDir));
      assert.match(out, /src\/symbol-fixture\.ts:2-5 First\.same <- 3,4/);
      assert.match(out, /src\/symbol-fixture\.ts:8-10 Second\.same <- 9/);
      assert.match(out, /src\/symbol-fixture\.ts:12 \[unclassified\]/);
      assert.match(out, /src\/symbol-fixture\.ts:2-5 First\.same <- 4/);
      const read = textOf(await mods.read.readRangesTool.handler({ specs: [
        `${fixture}:2-5`, `${fixture}:8-10`,
      ] }, workspaceDir));
      assert.match(read, /const marker = 1/);
      assert.match(read, /=== src\/symbol-fixture\.ts/);
    }
  });

  it('reads addresses emitted by both modes across multiple files', async () => {
    const second = 'src/round-trip-second.ts';
    fs.writeFileSync(path.join(workspaceDir, fixture), 'function first() {\n  return "roundtrip-first";\n}\n');
    fs.writeFileSync(path.join(workspaceDir, second), 'function second() {\n  return "roundtrip-second";\n}\n');
    const out = textOf(await mods.search.batchSearchTool.handler({ queries: [
      { pattern: 'roundtrip-first', path: fixture, outputMode: 'symbols', sortBy: 'mtime' },
      { pattern: 'roundtrip-second', path: second, outputMode: 'content', sortBy: 'mtime' },
    ] }, workspaceDir));
    const addresses = [...out.matchAll(/^(src\/[^\s:]+:\d+-\d+) \w+ <- \d+$/gm)].map((match) => match[1]);
    assert.deepEqual(addresses, [`${fixture}:1-3`, `${second}:1-3`]);
    const read = textOf(await mods.read.readRangesTool.handler({ specs: addresses }, workspaceDir));
    assert.match(read, /function first\(\) \{[\s\S]*return "roundtrip-first";/);
    assert.match(read, /function second\(\) \{[\s\S]*return "roundtrip-second";/);
    fs.rmSync(path.join(workspaceDir, second));
  });

  it('selects named functions inside anonymous callbacks and rejects overlapping definition lines', async () => {
    fs.writeFileSync(path.join(workspaceDir, fixture), [
      'items.map(() => {',
      '  function inner() {',
      '    return innerMarker;',
      '  }',
      '});',
      'class Example {',
      '  first() {',
      '    return overlapMarker;',
      '  } second() { return other; }',
      '}',
    ].join('\n'));
    const out = textOf(await mods.search.batchSearchTool.handler({ queries: [
      { pattern: 'innerMarker', path: fixture, outputMode: 'symbols', sortBy: 'mtime' },
      { pattern: 'overlapMarker', path: fixture, outputMode: 'symbols', sortBy: 'mtime' },
    ] }, workspaceDir));
    assert.match(out, /symbol-fixture\.ts:2-4 .*inner <- 3/);
    assert.match(out, /symbol-fixture\.ts:8 \[unclassified\]/);
    assert.doesNotMatch(out, /symbol-fixture\.ts:7-9/);
  });

  it('reports both omissions when a symbols warning needs space', async () => {
    fs.writeFileSync(path.join(workspaceDir, fixture), `function target() {\n  return "${'x'.repeat(80)}";\n}\n`);
    const content = { pattern: 'x', path: fixture, outputMode: 'content', sortBy: 'mtime', maxResults: 1 };
    const symbols = { pattern: 'x', path: fixture, outputMode: 'symbols', sortBy: 'mtime', maxResults: 1 };
    const baseline = textOf(await mods.search.batchSearchTool.handler({ queries: [content, symbols], maxChars: 200 }, workspaceDir));
    assert.ok(baseline.length <= 200);
    assert.match(baseline, /\[content truncated\]/);
    assert.match(baseline, /incomplete.*queries: 2/);
    assert.doesNotMatch(baseline, /\[truncated:/);
    assert.doesNotMatch(baseline, /\[search results incomplete\]/);
  });

  it('retains the content truncation warning alongside an incomplete symbols warning', async () => {
    fs.writeFileSync(path.join(workspaceDir, fixture), `function target() { return "${'x'.repeat(500)}"; }\n`);
    const out = textOf(await mods.search.batchSearchTool.handler({
      queries: [
        { pattern: 'x', path: fixture, outputMode: 'content', sortBy: 'mtime' },
        { pattern: 'x', path: fixture, outputMode: 'symbols', sortBy: 'mtime' },
      ],
      maxChars: 200,
    }, workspaceDir));
    assert.ok(out.length <= 200);
    assert.match(out, /\[truncated: showed \d+ of/);
    assert.match(out, /incomplete.*queries: 2/);
  });

  it('warns when making room for symbols removes previously untruncated content', async () => {
    fs.writeFileSync(path.join(workspaceDir, fixture), `function target() { return "${'x'.repeat(95)}"; }\n`);
    const out = textOf(await mods.search.batchSearchTool.handler({
      queries: [
        { pattern: 'x', path: fixture, outputMode: 'content', sortBy: 'mtime' },
        { pattern: 'x', path: fixture, outputMode: 'symbols', sortBy: 'mtime' },
      ],
      maxChars: 200,
    }, workspaceDir));
    assert.match(out, /\[(?:content truncated|truncated:)/);
    assert.match(out, /incomplete.*queries: 2/);
    assert.ok(out.length <= 200);
  });

  it('identifies every incomplete symbols query under a tight budget', async () => {
    fs.writeFileSync(path.join(workspaceDir, fixture), 'function target() { return marker; }\n');
    const out = textOf(await mods.search.batchSearchTool.handler({
      queries: [1, 2].map(() => ({ pattern: 'marker', path: fixture, outputMode: 'symbols', sortBy: 'mtime' })),
      maxChars: 200,
    }, workspaceDir));
    assert.ok(out.length <= 200);
    assert.match(out, /incomplete/);
    assert.match(out, /symbol-fixture\.ts:1-1 target <- 1/);
    assert.match(out, /queries: 2\b/);
  });

  it('keeps both omission notices within the budget for all twenty queries', async () => {
    const marker = 'x'.repeat(600);
    fs.writeFileSync(path.join(workspaceDir, fixture), `function target() { return "${marker}"; }\n`);
    const out = textOf(await mods.search.batchSearchTool.handler({
      queries: Array.from({ length: 20 }, () => ({
        pattern: marker, path: fixture, outputMode: 'symbols', sortBy: 'mtime',
      })),
      maxChars: 200,
    }, workspaceDir));
    assert.ok(out.length <= 200);
    assert.match(out, /\[content truncated\]|\[truncated:/);
    assert.match(out, /incomplete.*queries: 1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20/);
  });

  it('round-trips literal backslashes without confusing a different file', { skip: process.platform === 'win32' }, async () => {
    const literal = 'src/backslash\\target.ts';
    const other = 'src/backslash/target.ts';
    fs.mkdirSync(path.join(workspaceDir, 'src/backslash'), { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, literal), 'function correct() {\n  return backslashMarker;\n}\n');
    fs.writeFileSync(path.join(workspaceDir, other), 'function wrong() {\n  return backslashMarker;\n}\n');
    try {
      for (const sortBy of ['path', 'mtime']) {
        const direct = textOf(await mods.search.batchSearchTool.handler({
          pattern: 'backslashMarker', path: literal, outputMode: 'symbols', sortBy,
        }, workspaceDir));
        assert.ok(direct.includes(`${literal}:1-3 correct <- 2`), `direct (${sortBy}) failed: ${direct}`);
        assert.doesNotMatch(direct, /wrong/);

        const dirSearch = textOf(await mods.search.batchSearchTool.handler({
          pattern: 'backslashMarker', path: 'src', outputMode: 'symbols', sortBy,
        }, workspaceDir));
        assert.ok(dirSearch.includes(`${literal}:1-3 correct <- 2`), `dir (${sortBy}) missing literal: ${dirSearch}`);
        assert.ok(dirSearch.includes(`${other}:1-3 wrong <- 2`), `dir (${sortBy}) missing other: ${dirSearch}`);
      }
      const read = textOf(await mods.read.readRangesTool.handler({ specs: [`${literal}:1-3`] }, workspaceDir));
      assert.match(read, /function correct/);
      assert.doesNotMatch(read, /function wrong/);
    } finally {
      fs.rmSync(path.join(workspaceDir, literal));
      fs.rmSync(path.join(workspaceDir, 'src/backslash'), { recursive: true });
    }
  });

  it('omits addresses with Unicode line separators that batch_read cannot parse', async () => {
    const files = ['src/line\u2028separator.ts', 'src/paragraph\u2029separator.ts'];
    for (const file of files) fs.writeFileSync(path.join(workspaceDir, file), 'function target() { return separatorPathMarker; }\n');
    try {
      const out = textOf(await mods.search.batchSearchTool.handler({
        pattern: 'separatorPathMarker', path: 'src', outputMode: 'symbols', sortBy: 'mtime',
      }, workspaceDir));
      assert.match(out, /incomplete.*queries: 1/);
      for (const file of files) assert.ok(!out.includes(`${file}:1`));
    } finally {
      for (const file of files) fs.rmSync(path.join(workspaceDir, file));
    }
  });

  it('warns when a long query header leaves no room for symbols', async () => {
    const marker = 'x'.repeat(170);
    fs.writeFileSync(path.join(workspaceDir, fixture), `function target() { return "${marker}"; }\n`);
    const out = textOf(await mods.search.batchSearchTool.handler({
      pattern: marker, path: fixture, outputMode: 'symbols', sortBy: 'mtime', maxChars: 200,
    }, workspaceDir));
    assert.ok(out.length <= 200);
    assert.match(out, /incomplete.*queries: 1/);
  });

  it('does not emit unsafe read addresses for paths with trailing whitespace', { skip: process.platform === 'win32' }, async () => {
    const file = path.join(workspaceDir, 'src/unsafe-symbol.ts ');
    fs.writeFileSync(file, 'function target() { return unsafeMarker; }\n');
    try {
      const out = textOf(await mods.search.batchSearchTool.handler({
        pattern: 'unsafeMarker', path: 'src', outputMode: 'symbols', sortBy: 'mtime',
      }, workspaceDir));
      assert.match(out, /incomplete.*queries: 1/);
      assert.doesNotMatch(out, /unsafe-symbol\.ts :1/);
    } finally {
      fs.rmSync(file);
    }
  });

  it('does not repeat parent names across anonymous callbacks', async () => {
    fs.writeFileSync(path.join(workspaceDir, fixture), [
      'function outer() {',
      '  items.map(() => {',
      '    function inner() {',
      '      return nestedMarker;',
      '    }',
      '  });',
      '}',
    ].join('\n'));
    const out = textOf(await mods.search.batchSearchTool.handler({
      pattern: 'nestedMarker', path: fixture, outputMode: 'symbols', sortBy: 'mtime',
    }, workspaceDir));
    assert.match(out, /outer\.inner <- 4/);
    assert.doesNotMatch(out, /outer\.outer\.inner/);
  });

  it('keeps content output unchanged without unclassified hints when Node reaches maxResults', async () => {
    fs.writeFileSync(path.join(workspaceDir, fixture), 'marker one\nmarker two\n');
    const out = textOf(await mods.search.batchSearchTool.handler({
      pattern: 'marker', path: fixture, outputMode: 'content', sortBy: 'mtime', maxResults: 1,
    }, workspaceDir));
    assert.match(out, /marker one/);
    assert.doesNotMatch(out, /marker two|\[search results incomplete\]|function locations|\[unclassified\]/);
  });

  it('does not let non-function content matches burn the 30-item budget for later function hints', async () => {
    const plain = 'src/plain-constants.ts';
    const fns = 'src/real-functions.ts';
    fs.writeFileSync(path.join(workspaceDir, plain), Array.from({ length: 35 }, (_, i) => `const item${i} = "plainHintMarker";`).join('\n'));
    fs.writeFileSync(path.join(workspaceDir, fns), 'function targetFn() {\n  return "fnHintMarker";\n}\n');
    try {
      const out = textOf(await mods.search.batchSearchTool.handler({
        queries: [
          { pattern: 'plainHintMarker', path: plain, outputMode: 'content', sortBy: 'mtime' },
          { pattern: 'fnHintMarker', path: fns, outputMode: 'content', sortBy: 'mtime' },
        ],
      }, workspaceDir));
      assert.doesNotMatch(out, /## \[1\] function locations|\[unclassified\]/);
      assert.match(out, /## \[2\] function locations\nsrc\/real-functions\.ts:1-3 targetFn <- 2/);
    } finally {
      fs.rmSync(path.join(workspaceDir, plain));
      fs.rmSync(path.join(workspaceDir, fns));
    }
  });

  it('reports incomplete results and does not cut addresses at the output budget', async () => {
    fs.writeFileSync(path.join(workspaceDir, fixture), source);
    const out = textOf(await mods.search.batchSearchTool.handler({ queries: [
      { pattern: 'marker', path: fixture, outputMode: 'symbols', maxResults: 1, sortBy: 'mtime' },
    ], maxChars: 200 }, workspaceDir));
    assert.ok(out.length <= 200);
    assert.match(out, /incomplete/);
    assert.match(out, /src\/symbol-fixture\.ts:2-5 First\.same <- 3/);
  });

  it('does not merge same-line definitions or classify matches inside anonymous functions', async () => {
    fs.writeFileSync(path.join(workspaceDir, fixture), [
      'function outer() {',
      '  return items.map((x) => {',
      '    return x.marker;',
      '  });',
      '}',
      'function one() { return marker; } function two() { return marker; }',
    ].join('\n'));
    const out = textOf(await mods.search.batchSearchTool.handler({
      pattern: 'marker', path: fixture, outputMode: 'symbols', sortBy: 'mtime',
    }, workspaceDir));
    assert.match(out, /symbol-fixture\.ts:3 \[unclassified\]/);
    assert.match(out, /symbol-fixture\.ts:6 \[unclassified\]/);
  });

  it('keeps character and UTF-8 budgets with many multibyte locations', async () => {
    const dir = path.join(workspaceDir, 'src', '符号');
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 12; i++) {
      fs.writeFileSync(path.join(dir, `文件${i}.ts`), 'function target() {\n  return marker;\n}\n');
    }
    const out = textOf(await mods.search.batchSearchTool.handler({
      pattern: 'marker', path: 'src/符号', outputMode: 'symbols', sortBy: 'mtime', maxChars: 400,
    }, workspaceDir));
    assert.ok(out.length <= 400);
    assert.ok(Buffer.byteLength(out, 'utf8') <= 65536);
    assert.match(out, /incomplete/);
    assert.ok(out.split('\n').filter((line) => line.includes(' <- ')).every((line) => / <- 2$/.test(line)));
  });

  it('keeps oversized files unclassified rather than reading them for symbols', async () => {
    const large = path.join(workspaceDir, 'src/oversized-symbol.ts');
    fs.writeFileSync(large, `function target() {\n  return marker;\n}\n${' '.repeat(4 * 1024 * 1024)}`);
    const out = textOf(await mods.search.batchSearchTool.handler({
      pattern: 'marker', path: 'src/oversized-symbol.ts', outputMode: 'symbols', sortBy: 'mtime',
    }, workspaceDir));
    assert.match(out, /oversized-symbol\.ts:2 \[unclassified\]/);
    fs.rmSync(large);
  });

  it('refreshes ranges after a file changes and does not analyze count output', async () => {
    fs.writeFileSync(path.join(workspaceDir, fixture), `\n${source}`);
    const updated = textOf(await mods.search.batchSearchTool.handler({ queries: [
      { pattern: 'marker', path: fixture, outputMode: 'symbols', sortBy: 'mtime' },
      { pattern: 'marker', path: fixture, outputMode: 'count', sortBy: 'mtime' },
    ] }, workspaceDir));
    assert.match(updated, /src\/symbol-fixture\.ts:3-6 First\.same <- 4,5/);
    assert.match(updated, /src\/symbol-fixture\.ts:4/);
  });

  it('matches rg and pure-Node output across spaces, dashes, contextLines+maxResults, and multi-query batches', { skip: !hasRg && 'rg not available' }, async () => {
    const dir = path.join(workspaceDir, 'src/dir with space/sub-dir');
    fs.mkdirSync(dir, { recursive: true });
    const f1 = 'src/dir with space/sub-dir/a-file.ts';
    const f2 = 'src/dir with space/sub-dir/b-file.ts';
    fs.writeFileSync(path.join(workspaceDir, f1), [
      'export function alpha() {',
      '  const x = "parityToken";',
      '  const y = "afterOne";',
      '  return x + y;',
      '}',
      'export function beta() {',
      '  const pre = 1;',
      '  const z = "parityToken";',
      '  return pre + z.length;',
      '}',
    ].join('\n'));
    fs.writeFileSync(path.join(workspaceDir, f2), [
      'export function gamma() {',
      '  const one = "adjToken";',
      '  const two = "adjToken";',
      '  return one + two;',
      '}',
    ].join('\n'));
    // Force identical deterministic mtimes so mtime fallback sorts identically by path.
    const fixedTime = new Date(Date.now() - 5000);
    fs.utimesSync(path.join(workspaceDir, f1), fixedTime, fixedTime);
    fs.utimesSync(path.join(workspaceDir, f2), fixedTime, fixedTime);
    try {
      const queriesFor = (sortBy) => [
        { pattern: 'parityToken', path: 'src/dir with space', outputMode: 'content', contextLines: 1, maxResults: 1, sortBy },
        { pattern: 'adjToken', path: f2, outputMode: 'content', contextLines: 1, maxResults: 1, sortBy },
        { pattern: 'Token', path: 'src/dir with space', outputMode: 'symbols', sortBy },
      ];
      const rgOut = textOf(await mods.search.batchSearchTool.handler({ queries: queriesFor('path') }, workspaceDir));
      const nodeOut = textOf(await mods.search.batchSearchTool.handler({ queries: queriesFor('mtime') }, workspaceDir));
      assert.equal(rgOut, nodeOut);
      // Verify non-adjacent maxResults=1 did not leak match #2 separator or pre-context.
      assert.doesNotMatch(rgOut, /a-file\.ts-7-/);
      // Verify adjacent maxResults=1 rendered line 3 as post-context (`-3-`), not a match (`:3:`).
      assert.match(rgOut, /b-file\.ts-3-   const two = "adjToken";/);
    } finally {
      fs.rmSync(path.join(workspaceDir, 'src/dir with space'), { recursive: true, force: true });
    }
  });

  it('enforces 30-item and 1500-char caps, rejects non-text symbols mode, skips binary/symlink, and disambiguates parent/overload scopes', async () => {
    // Non-text queries must reject outputMode: "symbols"
    for (const type of ['glob', 'fuzzy', 'git']) {
      const bad = await mods.search.batchSearchTool.handler({
        queries: [{ type, pattern: type === 'git' ? 'status' : '*.ts', outputMode: 'symbols' }],
      }, workspaceDir);
      assert.equal(bad.isError, true);
      assert.match(textOf(bad), /symbols mode requires text or regex/);
    }

    // 30-item cap in symbols mode + 1500-char cap in content hints
    const manyFile = 'src/many-functions.ts';
    const manyLines = Array.from({ length: 35 }, (_, i) =>
      `function veryLongFunctionNameForBudgetTestingNumber${String(i).padStart(2, '0')}() {\n  return "capMarker${i}";\n}`).join('\n');
    fs.writeFileSync(path.join(workspaceDir, manyFile), `${manyLines}\n`);

    // Same-name functions across two parent scopes and two class overloads
    const scopeFile = 'src/parent-overload.ts';
    fs.writeFileSync(path.join(workspaceDir, scopeFile), [
      'function parentA() {',
      '  function dup() { return "scopeDupA"; }',
      '  return dup();',
      '}',
      'function parentB() {',
      '  function dup() { return "scopeDupB"; }',
      '  return dup();',
      '}',
      'class Codec {',
      '  decode(v: string): string; // overloadDup',
      '  decode(v: number): number; // overloadDup',
      '  decode(v: string | number) { return v; }',
      '}',
    ].join('\n'));

    // Binary file must stay unclassified
    const binFile = 'src/bin-symbol.ts';
    fs.writeFileSync(path.join(workspaceDir, binFile), Buffer.from('function bin() {\0return "binMarker";}\n'));

    try {
      const symOut = textOf(await mods.search.batchSearchTool.handler({
        pattern: 'capMarker', path: manyFile, outputMode: 'symbols', sortBy: 'mtime', maxChars: 32000,
      }, workspaceDir));
      const symItems = symOut.split('\n').filter((line) => line.includes(' <- '));
      assert.equal(symItems.length, 30);
      assert.match(symOut, /incomplete/);

      const contentOut = textOf(await mods.search.batchSearchTool.handler({
        pattern: 'capMarker', path: manyFile, outputMode: 'content', sortBy: 'mtime', maxChars: 32000,
      }, workspaceDir));
      const hintStart = contentOut.indexOf('\n\n## [1] function locations');
      assert.ok(hintStart > 0);
      const hintBlock = contentOut.slice(hintStart);
      assert.ok(hintBlock.length <= 1500, `Expected content hints <= 1500 chars, got ${hintBlock.length}`);

      const scopeOut = textOf(await mods.search.batchSearchTool.handler({
        queries: [
          { pattern: 'scopeDup', path: scopeFile, outputMode: 'symbols', sortBy: 'mtime' },
          { pattern: 'overloadDup', path: scopeFile, outputMode: 'symbols', sortBy: 'mtime' },
        ],
      }, workspaceDir));
      assert.match(scopeOut, /parent-overload\.ts:2-2 parentA\.dup <- 2/);
      assert.match(scopeOut, /parent-overload\.ts:6-6 parentB\.dup <- 6/);
      assert.match(scopeOut, /parent-overload\.ts:10-10 Codec\.decode <- 10/);
      assert.match(scopeOut, /parent-overload\.ts:11-11 Codec\.decode <- 11/);
      const readBack = textOf(await mods.read.readRangesTool.handler({
        specs: [`${scopeFile}:2-2`, `${scopeFile}:6-6`, `${scopeFile}:10-10`, `${scopeFile}:11-11`],
      }, workspaceDir));
      assert.match(readBack, /scopeDupA/);
      assert.match(readBack, /scopeDupB/);
      assert.match(readBack, /decode\(v: string\): string;/);
      assert.match(readBack, /decode\(v: number\): number;/);

      const binOut = textOf(await mods.search.batchSearchTool.handler({
        pattern: 'binMarker', path: binFile, outputMode: 'symbols', sortBy: 'mtime',
      }, workspaceDir));
      assert.doesNotMatch(binOut, /bin <-/);
    } finally {
      for (const rel of [manyFile, scopeFile, binFile]) fs.rmSync(path.join(workspaceDir, rel), { force: true });
    }
  });
});

describe('long command output keeps the tail', () => {
  it('batch_check shows the last error line, a truncation notice, and the total size', async () => {
    const res = await mods.check.runChecksTool.handler({ commands: ['node big-log.js'] }, workspaceDir);
    const out = textOf(res);
    assert.equal(res.isError, true);
    assert.ok(out.includes(TAIL_ERROR_LINE), `tail error line missing: ${out.slice(-400)}`);
    assert.match(out, /output truncated/i);
    assert.match(out, new RegExp(`${BIG_LOG_BYTES + TAIL_ERROR_LINE.length + 2} bytes`));
  });

  it('batch_edit verify shows the last error line and a truncation notice', async () => {
    const res = await mods.edit.applyEditsTool.handler(
      { edits: [{ path: 'src/new-file.ts', create: 'export {};\n' }], verify: 'node big-log.js' },
      workspaceDir,
    );
    const out = textOf(res);
    assert.ok(out.includes(TAIL_ERROR_LINE), `tail error line missing: ${out.slice(-400)}`);
    assert.match(out, /output truncated/i);
    fs.rmSync(path.join(workspaceDir, 'src/new-file.ts'), { force: true });
  });
});

describe('batch_read with only a path', () => {
  it('reads the whole file when it fits the budget', async () => {
    const res = await mods.read.readRangesTool.handler({ path: 'src/small.ts' }, workspaceDir);
    const out = textOf(res);
    assert.equal(res.isError, undefined);
    assert.match(out, /export const a = 1;/);
    assert.match(out, /export const b = 2;/);
    assert.doesNotMatch(out, /must provide ranges/);
  });

  it('never points the continuation back at line 1 when the first line is huge', async () => {
    fs.writeFileSync(path.join(workspaceDir, 'src/one-long-line.txt'), `${'y'.repeat(20000)}\nsecond\n`);
    const res = await mods.read.readRangesTool.handler({ path: 'src/one-long-line.txt', maxChars: 1000 }, workspaceDir);
    const out = textOf(res);
    assert.ok(out.length <= 1000, `output ${out.length} > 1000`);
    assert.match(out, /specs: \["src\/one-long-line\.txt:2-3"\]/);
  });

  it('returns the head of a large file plus the next range to read', async () => {
    const res = await mods.read.readRangesTool.handler({ files: [{ path: 'src/big.ts' }], maxChars: 1500 }, workspaceDir);
    const out = textOf(res);
    assert.equal(res.isError, undefined);
    assert.ok(out.length <= 1500, `output ${out.length} > 1500`);
    assert.match(out, /value0 = 0/);
    const next = /specs: \["src\/big\.ts:(\d+)-400"\]/.exec(out);
    assert.ok(next, `missing continuation hint: ${out.slice(-300)}`);
    // Line n holds value(n-1): the last shown line is K-1 and line K is not shown yet.
    const nextLine = Number(next[1]);
    assert.ok(out.includes(`value${nextLine - 2} = ${nextLine - 2};`), 'line before the continuation range missing');
    assert.ok(!out.includes(`value${nextLine - 1} = ${nextLine - 1};`), 'continuation range overlaps shown lines');
  });
});

describe('batch_search git queries', () => {
  it('accepts a leading git token and allows rev-list and remote -v', async () => {
    const res = await mods.search.batchSearchTool.handler(
      {
        queries: [
          { type: 'git', pattern: 'git status --short' },
          { type: 'git', pattern: 'rev-list --count HEAD' },
          { type: 'git', pattern: 'git remote -v' },
        ],
      },
      workspaceDir,
    );
    const out = textOf(res);
    assert.equal(res.isError, undefined, out);
    assert.match(out, /\b1\b/);
  });

  it('still blocks write commands, including prefixed and remote mutations', async () => {
    const blocked = [
      'git push origin main',
      'git commit -m x',
      'remote add origin https://example.com/x.git',
      'remote set-url origin https://example.com/x.git',
      'remote -v add origin x',
      'remote remove origin',
      'git -c core.pager=evil status',
      'rev-list --output=out.txt HEAD',
      'git',
      'grep --open-files-in-pager=turnless-no-such-pager x',
      'grep --open-files-in-p=turnless-no-such-pager x',
      'grep -Ols x',
      'grep -Oturnless-no-such-pager x',
      'grep -nOturnless-no-such-pager x',
      'grep -O1 x',
      'grep -1Oturnless-no-such-pager x',
      'grep -n1Oturnless-no-such-pager x',
      'status -v',
      'status --verbose',
      'status --ver',
      'describe --dirty',
      'describe --dirt',
      'describe --always --brok',
      'blame --contents ../outside.txt src/small.ts',
      'blame --cont=../outside.txt src/small.ts',
      'blame --ignore-revs-file=../outside.txt src/small.ts',
      'blame -S ../outside.txt src/small.ts',
      'diff --outp=out.txt',
      'remote show origin',
      'remote update',
      // git resolves a one-letter unique prefix too.
      'describe --b',
      'status --v',
      // A value-taking flag swallows the next word, so a listing flag there does not select list mode.
      'branch --format -l new-branch',
      'branch --sort -l new-branch',
      'tag --format -l new-tag',
      'tag --contains -l new-tag',
      // Exclude/pattern files are read from any path.
      'ls-files --exclude-from=../outside.txt -o',
      'ls-files --exclude-f ../outside.txt -o',
      'ls-files -X ../outside.txt -o',
      'ls-files -oX../outside.txt',
      'ls-files --exclude-per-directory=../outside.txt -o',
      'ls-files --exclude-per ../outside.txt -o',
      'grep --file=../outside.txt',
    ];
    for (const pattern of blocked) {
      const res = await mods.search.batchSearchTool.handler({ queries: [{ type: 'git', pattern }] }, workspaceDir);
      assert.equal(res.isError, true, `expected "${pattern}" to be blocked`);
      // A git runtime error would also set isError; the query must be refused before git runs.
      assert.match(textOf(res), /Disallowed|not allowed|allowlist|Only "|must specify/, `"${pattern}" reached git: ${textOf(res)}`);
    }
  });

  it('still allows exact options that share a prefix with a refused one', async () => {
    const res = await mods.search.batchSearchTool.handler(
      {
        queries: [
          { type: 'git', pattern: 'blame --ignore-rev HEAD src/small.ts' },
          { type: 'git', pattern: 'ls-files --exclude=*.js -o' },
          { type: 'git', pattern: 'branch --contains HEAD' },
          { type: 'git', pattern: 'branch --list --format %(refname:short)' },
        ],
      },
      workspaceDir,
    );
    const out = textOf(res);
    assert.doesNotMatch(out, /Disallowed|not allowed/, out);
  });

  it('refuses the query when the filter-driver config cannot be read in full', async () => {
    const configPath = path.join(workspaceDir, '.git', 'config');
    const original = fs.readFileSync(configPath, 'utf8');
    // More filter entries than the 128 KiB output cap holds: some drivers would stay enabled.
    const filters = Array.from({ length: 9000 }, (_, i) => `[filter "f${i}"]\n\tclean = x\n`).join('');
    fs.writeFileSync(configPath, original + filters);
    try {
      const res = await mods.search.batchSearchTool.handler({ queries: [{ type: 'git', pattern: 'status --short' }] }, workspaceDir);
      assert.equal(res.isError, true, textOf(res));
      assert.match(textOf(res), /filter/i);
    } finally {
      fs.writeFileSync(configPath, original);
    }
  });

  it('refuses the query when git cannot start to read the filter-driver config', async () => {
    const savedPath = process.env.PATH;
    process.env.PATH = path.join(tmpRoot, 'no-such-bin');
    try {
      const res = await mods.search.batchSearchTool.handler({ queries: [{ type: 'git', pattern: 'status --short' }] }, workspaceDir);
      assert.equal(res.isError, true, textOf(res));
      assert.match(textOf(res), /filter-driver config/, textOf(res));
    } finally {
      process.env.PATH = savedPath;
    }
  });

  it('still allows exact options that look like a dangerous prefix, and hides remote credentials', async () => {
    const res = await mods.search.batchSearchTool.handler(
      { queries: [{ type: 'git', pattern: 'grep --text -n winPath' }, { type: 'git', pattern: 'remote -v' }] },
      workspaceDir,
    );
    const out = textOf(res);
    assert.equal(res.isError, undefined, out);
    assert.match(out, /winPath/);
    assert.doesNotMatch(out, /not-a-real-token/);
    assert.match(out, /https:\/\/\*\*\*@example\.com/);
  });

  it('does not run programs named by the repo config (core.fsmonitor)', async () => {
    const marker = path.join(workspaceDir, 'fsmonitor-ran');
    fs.writeFileSync(path.join(workspaceDir, 'fsmon.js'), `require('fs').writeFileSync(${JSON.stringify(marker)}, '');\n`);
    git(['config', 'core.fsmonitor', 'node fsmon.js']);
    try {
      await mods.search.batchSearchTool.handler({ queries: [{ type: 'git', pattern: 'status --short' }] }, workspaceDir);
      assert.equal(fs.existsSync(marker), false, 'repo-configured fsmonitor program ran');
    } finally {
      git(['config', '--unset', 'core.fsmonitor']);
      fs.rmSync(marker, { force: true });
      fs.rmSync(path.join(workspaceDir, 'fsmon.js'), { force: true });
    }
  });

  it('does not run clean/smudge filter drivers named by the repo config', async () => {
    const marker = path.join(workspaceDir, 'filter-ran');
    const script = path.join(workspaceDir, 'filt.js');
    fs.writeFileSync(script, `require('fs').writeFileSync(${JSON.stringify(marker)}, ''); process.stdin.pipe(process.stdout);\n`);
    fs.writeFileSync(path.join(workspaceDir, '.gitattributes'), 'src/small.ts filter=evil\n');
    git(['config', 'filter.evil.clean', 'node filt.js']);
    fs.appendFileSync(path.join(workspaceDir, 'src/small.ts'), '// touched\n');
    try {
      await mods.search.batchSearchTool.handler(
        { queries: [{ type: 'git', pattern: 'diff --stat' }, { type: 'git', pattern: 'blame src/small.ts' }] },
        workspaceDir,
      );
      assert.equal(fs.existsSync(marker), false, 'repo-configured filter driver ran');
    } finally {
      git(['config', '--unset', 'filter.evil.clean']);
      git(['checkout', '--', 'src/small.ts']);
      for (const f of [marker, script, path.join(workspaceDir, '.gitattributes')]) fs.rmSync(f, { force: true });
    }
  });

  it('does not run textconv drivers on stash diffs', async () => {
    const marker = path.join(workspaceDir, 'textconv-ran');
    const script = path.join(workspaceDir, 'tconv.js');
    fs.writeFileSync(script, `require('fs').writeFileSync(${JSON.stringify(marker)}, ''); process.stdout.write(require('fs').readFileSync(process.argv[2]));\n`);
    fs.writeFileSync(path.join(workspaceDir, '.gitattributes'), 'src/small.ts diff=evil\n');
    git(['config', 'diff.evil.textconv', 'node tconv.js']);
    fs.appendFileSync(path.join(workspaceDir, 'src/small.ts'), '// stashed\n');
    git(['stash', 'push', '-q', '--', 'src/small.ts']);
    try {
      await mods.search.batchSearchTool.handler(
        { queries: [{ type: 'git', pattern: 'stash list -p' }, { type: 'git', pattern: 'stash show -p' }] },
        workspaceDir,
      );
      assert.equal(fs.existsSync(marker), false, 'repo-configured textconv ran on a stash diff');
    } finally {
      git(['stash', 'drop', '-q']);
      git(['config', '--unset', 'diff.evil.textconv']);
      for (const f of [marker, script, path.join(workspaceDir, '.gitattributes')]) fs.rmSync(f, { force: true });
    }
  });

  it('defaults the git timeout to 30 s and exposes a per-query timeoutSec', () => {
    assert.equal(mods.search.DEFAULT_GIT_TIMEOUT_MS, 30000);
    const querySchema = mods.search.batchSearchTool.inputSchema.properties.queries.items;
    assert.ok(querySchema.properties.timeoutSec, 'queries[].timeoutSec missing');
  });
});

describe('batch_edit status header', () => {
  it('starts with write, verify and rollback states and keeps edits when verify fails', async () => {
    const res = await mods.edit.applyEditsTool.handler(
      { edits: [{ path: 'src/kept.ts', create: 'export const kept = 1;\n' }], verify: 'node -e "process.exit(3)"' },
      workspaceDir,
    );
    const firstLine = textOf(res).split('\n')[0];
    assert.match(firstLine, /write=applied/);
    assert.match(firstLine, /verify=fail/);
    assert.match(firstLine, /rollback=none/);
    assert.ok(fs.existsSync(path.join(workspaceDir, 'src/kept.ts')));
    fs.rmSync(path.join(workspaceDir, 'src/kept.ts'), { force: true });
  });

  it('starts rejected and dry-run responses with the status line too', async () => {
    const rejected = await mods.edit.applyEditsTool.handler({ edits: [{ path: '../outside.ts', create: 'x' }] }, workspaceDir);
    assert.equal(rejected.isError, true);
    assert.match(textOf(rejected).split('\n')[0], /^Status: write=none.*verify=not run.*rollback=none/);
    const dry = await mods.edit.applyEditsTool.handler(
      { edits: [{ path: 'src/dry.ts', create: 'x' }], dryRun: true },
      workspaceDir,
    );
    assert.match(textOf(dry).split('\n')[0], /^Status: write=dry run/);
  });

  it('keeps the verify result when the diff preview is larger than maxChars', async () => {
    const res = await mods.edit.applyEditsTool.handler(
      {
        edits: [{ path: 'src/huge.ts', create: 'export const y = 1;\n'.repeat(2000) }],
        verify: 'node big-log.js',
        maxChars: 3000,
      },
      workspaceDir,
    );
    const out = textOf(res);
    assert.ok(out.length <= 3000, `output ${out.length} > 3000`);
    assert.ok(out.includes(TAIL_ERROR_LINE), 'verify tail lost behind the diff preview');
    fs.rmSync(path.join(workspaceDir, 'src/huge.ts'), { force: true });
  });

  it('reports a command that cannot start as a failed run instead of throwing', async () => {
    // spawn() throws synchronously here; batch_edit verify runs after the write and must still report it.
    const res = await mods.process.execCommand('node -e 1\u0000', { cwd: workspaceDir });
    assert.equal(res.exitCode, 1);
    assert.match(res.stderr, /failed to start/);
    const argsRes = await mods.process.execArgs('node\u0000', [], { cwd: workspaceDir });
    assert.equal(argsRes.exitCode, 1);
  });

  it('keeps a rejected response within the caller maxChars', async () => {
    const longName = `src/${'n'.repeat(400)}.ts`;
    const res = await mods.edit.applyEditsTool.handler(
      { edits: [{ path: longName, hunks: [{ target: 'x', replacement: 'y' }] }], maxChars: 200 },
      workspaceDir,
    );
    const out = textOf(res);
    assert.equal(res.isError, true);
    assert.ok(out.length <= 200, `got ${out.length}`);
    assert.match(out.split('\n')[0], /^Status: write=none/);
  });

  it('describes rollback scope instead of a generic "rollback on failure"', () => {
    const desc = mods.edit.applyEditsTool.description;
    assert.doesNotMatch(desc, /rollback on failure/i);
    assert.match(desc, /verify/i);
  });
});

describe('output budget includes the footer', () => {
  it('capOutput never exceeds maxChars', () => {
    for (const max of [200, 1000, 8000]) {
      const capped = mods.budget.capOutput('line of text\n'.repeat(5000), max);
      assert.equal(capped.truncated, true);
      assert.ok(capped.text.length <= max, `max=${max} got ${capped.text.length}`);
    }
  });

  it('batch_check full mode keeps each failing command\'s last line', async () => {
    const commands = ['node big-log.js', 'node big-log.js', 'node big-log.js', 'node big-log.js'];
    const res = await mods.check.runChecksTool.handler({ commands, outputMode: 'full', maxChars: 2000 }, workspaceDir);
    const out = textOf(res);
    assert.ok(out.length <= 2000, `got ${out.length}`);
    assert.equal(out.split(TAIL_ERROR_LINE).length - 1, commands.length, `a command lost its tail: ${out}`);
  });

  it('clipping stays within the limit even when the limit is tiny', () => {
    for (const max of [0, 5, 12, 39, 41, 100]) {
      assert.ok(mods.budget.clipLongLine('z'.repeat(500), max).length <= max, `clipLongLine max=${max}`);
      const report = `${'t'.repeat(100)}\n${'l'.repeat(100)}`;
      assert.ok(mods.budget.clipKeepingTitleAndTail(report, max).length <= max, `clipKeepingTitleAndTail max=${max}`);
    }
  });

  it('whole-file reads with long paths all keep a read-next spec within the budget', async () => {
    const names = [1, 2, 3].map((n) => `src/${String(n).repeat(90)}.txt`);
    for (const name of names) fs.writeFileSync(path.join(workspaceDir, name), `${'w'.repeat(3000)}\nend\n`);
    try {
      const res = await mods.read.readRangesTool.handler({ files: names.map((p) => ({ path: p })), maxChars: 600 }, workspaceDir);
      const out = textOf(res);
      assert.ok(out.length <= 600, `got ${out.length}`);
      const missing = names.filter((name) => !out.includes(`${name}:`));
      if (missing.length > 0) assert.match(out, new RegExp(`${missing.length} more block\\(s\\) not shown`), out);
    } finally {
      for (const name of names) fs.rmSync(path.join(workspaceDir, name), { force: true });
    }
  });

  it('a whole-file read on the smallest budget still names the range to read', async () => {
    fs.writeFileSync(path.join(workspaceDir, 'src/one-long-line.txt'), `${'y'.repeat(20000)}\nsecond\n`);
    const res = await mods.read.readRangesTool.handler({ path: 'src/one-long-line.txt', maxChars: 200 }, workspaceDir);
    const out = textOf(res);
    assert.ok(out.length <= 200, `got ${out.length}`);
    assert.match(out, /specs: \["src\/one-long-line\.txt:\d-3"\]/, out);
  });

  it('following read-next at maxChars 200 past a 20,000-char line ends instead of looping', async () => {
    fs.writeFileSync(path.join(workspaceDir, 'src/one-long-line.txt'), `${'y'.repeat(20000)}\nsecond\n`);
    await followReadNext({ path: 'src/one-long-line.txt' }, 200);
    await followReadNext({ specs: ['src/one-long-line.txt:1-3'] }, 200);
  });

  it('a partly read file plus 60 large blocks hands back at most 40 specs in total', async () => {
    fs.writeFileSync(path.join(workspaceDir, 'src/wide.txt'), `${'w'.repeat(1500)}\n`.repeat(10));
    const whole = Array.from({ length: 30 }, () => [1, 400]);
    try {
      await followReadNext(
        { files: [{ path: 'src/wide.txt' }, { path: 'src/big.ts', ranges: whole }, { path: 'src/big.ts', ranges: whole }] },
        3000,
        { maxRounds: 3, mustEnd: false },
      );
    } finally {
      fs.rmSync(path.join(workspaceDir, 'src/wide.txt'), { force: true });
    }
  });

  it('never drops a file it read: unshown files are listed or counted, within maxChars', async () => {
    const short = 'src/short.txt';
    const longNames = ['a', 'b'].map((c) => `src/${c.repeat(94)}.txt`);
    fs.writeFileSync(path.join(workspaceDir, short), `${'s'.repeat(60)}\n${'t'.repeat(60)}\n`);
    for (const name of longNames) fs.writeFileSync(path.join(workspaceDir, name), `${'L'.repeat(5000)}\n`.repeat(5));
    try {
      const res = await mods.read.readRangesTool.handler(
        { files: [short, ...longNames].map((p) => ({ path: p })), maxChars: 400 },
        workspaceDir,
      );
      const out = textOf(res);
      assert.ok(out.length <= 400, `got ${out.length}`);
      const missing = [short, ...longNames].filter((name) => !out.includes(name));
      if (missing.length > 0) assert.match(out, new RegExp(`${missing.length} more block\\(s\\) not shown`), out);
      assert.match(out, /read next with specs|more block\(s\) not shown/, out);
    } finally {
      for (const name of [short, ...longNames]) fs.rmSync(path.join(workspaceDir, name), { force: true });
    }
  });

  it('stays under the 64 KiB byte cap with 3-byte characters at maxChars 32000', async () => {
    const cjk = 'src/cjk.txt';
    const longName = `src/${'c'.repeat(94)}.txt`;
    fs.writeFileSync(path.join(workspaceDir, cjk), `${'中'.repeat(100)}\n`.repeat(318));
    fs.writeFileSync(path.join(workspaceDir, longName), `${'w'.repeat(3000)}\n`);
    try {
      const res = await mods.read.readRangesTool.handler(
        { files: [{ path: cjk }, { path: longName }], maxChars: 32000 },
        workspaceDir,
      );
      const out = textOf(res);
      assert.ok(out.length <= 32000, `chars ${out.length}`);
      assert.ok(Buffer.byteLength(out, 'utf8') <= 65536, `bytes ${Buffer.byteLength(out, 'utf8')}`);
      assert.match(out, /read next with specs: \["src\/cjk\.txt:\d+-319"/, out.slice(-400));
    } finally {
      for (const name of [cjk, longName]) fs.rmSync(path.join(workspaceDir, name), { force: true });
    }
  });

  // Follow the read-next specs the way an agent would, at the same budget. Every round must fit, show file content
  // or say the budget is too small, hand back at most 40 specs, and (unless mustEnd is false) the chain must end.
  async function followReadNext(firstArgs, maxChars, { maxRounds = 6, mustEnd = true } = {}) {
    let args = firstArgs;
    for (let round = 0; round < maxRounds; round++) {
      const res = await mods.read.readRangesTool.handler({ ...args, maxChars }, workspaceDir);
      const out = textOf(res);
      assert.notEqual(res.isError, true, `round ${round} rejected: ${out.slice(0, 300)}`);
      assert.ok(out.length <= maxChars, `round ${round}: ${out.length} chars`);
      assert.ok(Buffer.byteLength(out, 'utf8') <= 65536, `round ${round}: ${Buffer.byteLength(out, 'utf8')} bytes`);
      assert.match(out, /^\s*\d+ \| |raise maxChars/m, `round ${round} shows no content and no budget notice: ${out}`);
      const specs = [...out.matchAll(/read next with specs: (\[[^\]]*\])/g)].flatMap((m) => JSON.parse(m[1]));
      assert.ok(specs.length <= 40, `round ${round} hands back ${specs.length} specs`);
      for (const spec of specs) {
        const [, start, end] = /:(\d+)-(\d+)$/.exec(spec) ?? [];
        assert.ok(Number(start) <= Number(end), `reversed range in ${spec}`);
      }
      if (specs.length === 0) return round;
      assert.notDeepEqual(specs, args.specs, `round ${round} points back at the same specs`);
      args = { specs };
    }
    if (!mustEnd) return maxRounds;
    assert.fail(`read-next chain did not end within ${maxRounds} rounds`);
  }

  it('a single line of 23,000 3-byte characters stays under the byte cap and the read-next chain ends', async () => {
    fs.writeFileSync(path.join(workspaceDir, 'src/cjk-line.txt'), '中'.repeat(23000));
    try {
      await followReadNext({ path: 'src/cjk-line.txt' }, 32000);
      await followReadNext({ specs: ['src/cjk-line.txt:1-1'] }, 32000);
    } finally {
      fs.rmSync(path.join(workspaceDir, 'src/cjk-line.txt'), { force: true });
    }
  });

  it('a single 5,000-char ASCII line never yields a reversed range', async () => {
    fs.writeFileSync(path.join(workspaceDir, 'src/ascii-line.txt'), 'a'.repeat(5000));
    try {
      await followReadNext({ path: 'src/ascii-line.txt' }, 300);
      await followReadNext({ specs: ['src/ascii-line.txt:1-1'] }, 300);
    } finally {
      fs.rmSync(path.join(workspaceDir, 'src/ascii-line.txt'), { force: true });
    }
  });

  it('with more than 40 blocks not shown, the listed specs are accepted by batch_read', async () => {
    // 60 blocks far larger than the budget: the first is cut and the other 59 compete for the closing list.
    const wholeRanges = Array.from({ length: 30 }, () => '1-400').join(',');
    const res = await mods.read.readRangesTool.handler(
      { specs: [`src/big.ts:${wholeRanges}`, `src/big.ts:${wholeRanges}`], maxChars: 3000 },
      workspaceDir,
    );
    const out = textOf(res);
    assert.ok(out.length <= 3000, `got ${out.length}`);
    assert.match(out, /more block\(s\) not shown/);
    // Passed back at the same budget, the list keeps making progress.
    await followReadNext({ specs: JSON.parse(/read next with specs: (\[[^\]]*\])/.exec(out)[1]) }, 3000, { maxRounds: 3, mustEnd: false });
  });

  it('a tool response respects a small maxChars', async () => {
    const res = await mods.read.readRangesTool.handler({ specs: ['src/big.ts:1-400'], maxChars: 300 }, workspaceDir);
    assert.ok(textOf(res).length <= 300, `got ${textOf(res).length}`);
  });
});

describe('batch_outline errors', () => {
  it('flags a missing file as an error', async () => {
    const res = await mods.outline.outlineTool.handler({ paths: ['src/missing.ts'] }, workspaceDir);
    assert.equal(res.isError, true);
    assert.match(textOf(res), /File not found/);
  });

  it('reports an unsupported file type differently from a file without symbols', async () => {
    const res = await mods.outline.outlineTool.handler({ paths: ['notes.xyz', 'src/plain.ts'] }, workspaceDir);
    const [unsupported, plain] = textOf(res).split('\n\n');
    assert.match(unsupported, /unsupported file type/i);
    assert.doesNotMatch(unsupported, /no symbols found/);
    assert.match(plain, /no symbols found/);
  });
});

describe('Claude routing guidance', () => {
  const toolNames = ['batch_search', 'batch_outline', 'batch_read', 'batch_edit', 'batch_check'];

  it('rules name all 5 tools and show a same-file multi-section specs example', () => {
    const rules = mods.rules.renderRoutingRules('claude');
    for (const name of toolNames) assert.ok(rules.includes(name), `rules miss ${name}`);
    assert.match(rules, /same file/i);
    assert.match(rules, /specs: \["[^"]+:\d+-\d+(,\d+-\d+)+"\]/);
  });

  it('server instructions name all 5 tools and the same-file specs case', () => {
    const text = mods.server.CLAUDE_ROUTING_INSTRUCTIONS;
    for (const name of toolNames) assert.ok(text.includes(name), `instructions miss ${name}`);
    assert.match(text, /same file/i);
    assert.match(text, /specs/);
  });

  it('preloads exactly batch_search and batch_read', () => {
    assert.deepEqual([...mods.server.CLAUDE_ALWAYS_LOAD_TOOLS].sort(), ['batch_read', 'batch_search']);
  });

  it('puts the tool tip at the top of the snapshot and never cuts it', () => {
    for (let i = 0; i < 60; i++) fs.mkdirSync(path.join(workspaceDir, `dir-${String(i).padStart(2, '0')}`), { recursive: true });
    const snapshot = mods.snapshot.buildWorkspaceSnapshot(workspaceDir, { maxChars: 400 });
    const lines = snapshot.split('\n');
    assert.match(lines[1], /^Tip: /);
    assert.match(lines[1], /batch_check/);
    assert.ok(snapshot.length <= 400, `snapshot ${snapshot.length} > 400`);
  });
});
