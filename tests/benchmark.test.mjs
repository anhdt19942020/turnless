import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');

let tmpBundleDir;
let offlineMod;
let fixtureMod;
let liveAbMod;

before(async () => {
  tmpBundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnless-bench-test-'));

  await esbuild.build({
    entryPoints: [
      path.join(ROOT_DIR, 'benchmark/offline-analyze.ts'),
      path.join(ROOT_DIR, 'benchmark/fixture-repo.ts'),
      path.join(ROOT_DIR, 'benchmark/live-ab.ts'),
    ],
    outdir: tmpBundleDir,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    outExtension: { '.js': '.mjs' },
    logLevel: 'silent',
  });

  offlineMod = await import(pathToFileURL(path.join(tmpBundleDir, 'offline-analyze.mjs')).href);
  fixtureMod = await import(pathToFileURL(path.join(tmpBundleDir, 'fixture-repo.mjs')).href);
  liveAbMod = await import(pathToFileURL(path.join(tmpBundleDir, 'live-ab.mjs')).href);
});

after(() => {
  if (tmpBundleDir) {
    fs.rmSync(tmpBundleDir, { recursive: true, force: true });
  }
});

describe('offline-analyze', () => {
  it('detects all 5 burst classes and oversized outputs in Claude JSONL', () => {
    const oversizedText = 'x'.repeat(9200);
    const lines = [
      // Cold-start orientation across turns 0 and 1
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'm1',
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'c1', name: 'Bash', input: { command: 'ls -la' } },
            { type: 'tool_use', id: 'c2', name: 'Bash', input: { command: 'git status --short' } },
          ],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'm2',
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'c3', name: 'Read', input: { file_path: 'package.json' } }],
        },
      }),
      // Search burst across adjacent turns (Grep + Glob + read-only git log)
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'm3',
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'c4', name: 'Grep', input: { pattern: 'handleOrder' } },
            { type: 'tool_use', id: 'c5', name: 'Glob', input: { pattern: 'src/**/*.ts' } },
          ],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'm4',
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'c6', name: 'Bash', input: { command: 'git log -n 5 --oneline' } }],
        },
      }),
      // Multi-file read burst across adjacent turns
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'm5',
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'c7', name: 'Read', input: { file_path: 'src/a.ts' } }],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'm6',
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'c8', name: 'Read', input: { file_path: 'src/b.ts' } }],
        },
      }),
      JSON.stringify({
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'c8', content: oversizedText }],
        },
      }),
      // Edit + verify sequence across adjacent turns
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'm7',
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'c9', name: 'Edit', input: { file_path: 'src/a.ts' } }],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'm8',
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'c10', name: 'Bash', input: { command: 'npm test' } }],
        },
      }),
      // Multi-check burst across adjacent turns
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'm9',
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'c11', name: 'Bash', input: { command: 'npm run typecheck' } }],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'm10',
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'c12', name: 'Bash', input: { command: 'npm run lint' } }],
        },
      }),
      'not-valid-json-ignored',
    ];

    const res = offlineMod.analyzeClaudeLines(lines);

    assert.equal(res.host, 'claude');
    assert.equal(res.totalToolCalls, 12);
    assert.equal(res.burstBreakdown.coldStartBursts, 1);
    assert.equal(res.burstBreakdown.searchBursts, 1);
    assert.equal(res.burstBreakdown.readBursts, 1);
    assert.equal(res.burstBreakdown.editVerifyBursts, 1);
    assert.equal(res.burstBreakdown.checkBursts, 1);

    // 3 coldStart -> 0, 3 search -> 1, 2 read -> 1, 2 edit+verify -> 1, 2 checks -> 1 => projected 4
    assert.equal(res.batchableCalls, 12);
    assert.equal(res.projectedTurnlessCalls, 4);
    assert.equal(res.callsSaved, 8);
    assert.equal(res.callsSavedPct, 66.7);
    assert.equal(res.oversizedToolOutputs, 1);
    // coldStart saves 2 turns, search saves 1, read saves 1, edit+verify saves 1, checks saves 1 => 6
    assert.equal(res.estimatedTurnsSaved, 6);
    assert.ok(res.estimatedTokensSaved > 9000);
  });

  it('parses OMP toolCall/tool_use messages and aggregates combined report', () => {
    const ompLines = [
      JSON.stringify({
        type: 'message',
        message: {
          role: 'assistant',
          content: [
            { type: 'toolCall', name: 'grep', arguments: { pattern: 'foo' } },
            { type: 'tool_use', name: 'glob', input: { pattern: 'src/*.ts' } },
          ],
        },
      }),
      JSON.stringify({
        type: 'message',
        message: {
          role: 'assistant',
          content: [
            { type: 'toolCall', name: 'read', arguments: { path: 'src/one.ts' } },
            { type: 'toolCall', name: 'read', arguments: { path: 'src/two.ts' } },
          ],
        },
      }),
      JSON.stringify({
        type: 'message',
        message: {
          role: 'toolResult',
          content: [{ type: 'text', text: 'z'.repeat(8500) }],
        },
      }),
    ];

    const ompRes = offlineMod.analyzeOmpLines(ompLines);
    assert.equal(ompRes.host, 'omp');
    assert.equal(ompRes.totalToolCalls, 4);
    assert.equal(ompRes.projectedTurnlessCalls, 2);
    assert.equal(ompRes.callsSaved, 2);
    assert.equal(ompRes.callsSavedPct, 50);
    assert.equal(ompRes.oversizedToolOutputs, 1);

    const claudeRes = offlineMod.analyzeClaudeLines([
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'c1',
          role: 'assistant',
          content: [
            { type: 'tool_use', name: 'Read', input: { file_path: 'src/x.ts' } },
            { type: 'tool_use', name: 'Read', input: { file_path: 'src/y.ts' } },
          ],
        },
      }),
    ]);

    const report = offlineMod.buildOfflineReport([claudeRes], [ompRes]);
    assert.equal(report.hosts.claude.sessionsAnalyzed, 1);
    assert.equal(report.hosts.omp.sessionsAnalyzed, 1);
    assert.equal(report.combined.sessionsAnalyzed, 2);
    assert.equal(report.combined.totalToolCalls, 6);
    assert.equal(report.combined.projectedTurnlessCalls, 3);
    assert.equal(report.combined.callsSaved, 3);
    assert.equal(report.methodology.estimatedOnly, true);

    const serialized = JSON.stringify(report);
    assert.doesNotThrow(() => offlineMod.assertSanitizedReport(serialized));
  });

  it('assertSanitizedReport rejects leaked paths, home dirs, and usernames', () => {
    assert.throws(() => offlineMod.assertSanitizedReport('{"p":"C:\\\\dev\\\\secret"}'));
    assert.throws(() => offlineMod.assertSanitizedReport('{"p":"D:\\\\work\\\\sample-repo"}'));
    assert.throws(() => offlineMod.assertSanitizedReport('{"p":"/Users/alice/code"}'));
    assert.throws(() => offlineMod.assertSanitizedReport('{"p":"/home/bob/work"}'));
    assert.throws(() => offlineMod.assertSanitizedReport(JSON.stringify({ home: os.homedir() })));

    const username = os.userInfo().username;
    if (username && username.length >= 3) {
      assert.throws(() => offlineMod.assertSanitizedReport(JSON.stringify({ actor: username })));
    }
  });
});

describe('fixture-repo', () => {
  it('creates a valid ~16-file fixture whose own node --test and lint pass before mutations', () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnless-fixture-test-'));
    try {
      const result = fixtureMod.createFixtureRepo(repoDir, { initGit: true });
      assert.equal(result.files.length, 17);
      assert.equal(fs.existsSync(path.join(repoDir, 'package.json')), true);
      assert.equal(fs.existsSync(path.join(repoDir, 'tsconfig.json')), true);
      assert.equal(fs.existsSync(path.join(repoDir, '.git')), true);

      const childEnv = { ...process.env };
      delete childEnv.NODE_TEST_CONTEXT;

      const tscJs = path.join(ROOT_DIR, 'node_modules', 'typescript', 'bin', 'tsc');
      execFileSync('node', [tscJs], {
        cwd: repoDir,
        env: childEnv,
        encoding: 'utf8',
        windowsHide: true,
      });

      const testOut = execFileSync('node', ['--test', 'tests/handlers.test.mjs', 'tests/paginate.test.mjs', 'tests/config.test.mjs'], {
        cwd: repoDir,
        env: childEnv,
        encoding: 'utf8',
        windowsHide: true,
      });
      assert.match(testOut, /pass\s+7/i);
      assert.match(testOut, /fail\s+0/i);

      const lintOut = execFileSync('node', ['scripts/lint.mjs'], {
        cwd: repoDir,
        env: childEnv,
        encoding: 'utf8',
        windowsHide: true,
      });
      assert.match(lintOut, /Lint clean/);

      execFileSync('node', [tscJs, '--noEmit'], {
        cwd: repoDir,
        env: childEnv,
        encoding: 'utf8',
        windowsHide: true,
      });
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });
});

describe('live-ab helpers', () => {
  it('defines 6 deterministic paired tasks and parses claude json output', () => {
    const tasks = liveAbMod.buildLiveAbTasks();
    assert.equal(tasks.length, 6);
    assert.deepEqual(
      tasks.map((t) => t.id),
      [
        't1-symbol-audit',
        't2-cross-file-rename',
        't3-bugfix-and-verify',
        't4-multi-check-triage',
        't5-add-feature-endpoint',
        't6-config-and-git-inspect',
      ],
    );

    const parsed = liveAbMod.parseClaudeJsonOutput(
      JSON.stringify({
        result: 'ok',
        is_error: false,
        num_turns: 3,
        duration_ms: 4200,
        total_cost_usd: 0.0123,
        usage: {
          input_tokens: 1200,
          output_tokens: 340,
          cache_read_input_tokens: 800,
        },
      }),
    );
    assert.equal(parsed.resultText, 'ok');
    assert.equal(parsed.isError, false);
    assert.equal(parsed.numTurns, 3);
    assert.equal(parsed.durationMs, 4200);
    assert.equal(parsed.totalCostUsd, 0.0123);
    assert.equal(parsed.inputTokens, 1200);
    assert.equal(parsed.outputTokens, 340);
    assert.equal(parsed.cacheReadInputTokens, 800);
  });
});
