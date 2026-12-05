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

  it('counts real turnless MCP calls per host naming and splits with/without cohorts', () => {
    assert.equal(offlineMod.turnlessToolName('mcp__turnless__batch_search'), 'batch_search');
    assert.equal(offlineMod.turnlessToolName('mcp_turnless_turnless_batch_read'), 'batch_read');
    assert.equal(offlineMod.turnlessToolName('Read'), null);
    assert.equal(offlineMod.turnlessToolName('mcp__other__search'), null);

    const withTurnless = offlineMod.analyzeClaudeLines([
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'a1',
          role: 'assistant',
          content: [
            { type: 'tool_use', name: 'mcp__turnless__batch_search', input: { queries: [] } },
            { type: 'tool_use', name: 'mcp__turnless__batch_read', input: { files: [] } },
          ],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'a2',
          role: 'assistant',
          content: [{ type: 'tool_use', name: 'mcp__turnless__batch_search', input: { queries: [] } }],
        },
      }),
    ]);
    assert.equal(withTurnless.toolTurns, 2);
    assert.deepEqual(withTurnless.turnlessToolCounts, { batch_search: 2, batch_read: 1 });

    const agyWithTurnless = offlineMod.analyzeAntigravityLines([
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'mcp_turnless_turnless_batch_check', args: { commands: [] } }],
      }),
    ]);
    assert.deepEqual(agyWithTurnless.turnlessToolCounts, { batch_check: 1 });

    const ompViaShell = offlineMod.analyzeOmpLines([
      JSON.stringify({
        type: 'message',
        message: {
          role: 'assistant',
          content: [
            { type: 'toolCall', name: 'bash', arguments: { command: 'mcp__turnless_batch_search --help' } },
            { type: 'toolCall', name: 'bash', arguments: { command: `mcp__turnless_batch_search -j '{"queries":[]}'` } },
            { type: 'toolCall', name: 'bash', arguments: { command: 'git status' } },
            { type: 'toolCall', name: 'bash', arguments: { command: 'mcp__turnless_batch_check --help; git branch --show-current' } },
            { type: 'toolCall', name: 'bash', arguments: { command: `cd repo && mcp__turnless_batch_read -j '{"specs":["a.ts:1-5"]}'` } },
          ],
        },
      }),
    ]);
    assert.deepEqual(ompViaShell.turnlessToolCounts, { batch_search: 1, batch_read: 1 });

    const withoutTurnless = offlineMod.analyzeClaudeLines([
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'b1',
          role: 'assistant',
          content: [
            { type: 'tool_use', name: 'Read', input: { file_path: 'src/x.ts' } },
            { type: 'tool_use', name: 'Read', input: { file_path: 'src/y.ts' } },
          ],
        },
      }),
    ]);
    assert.deepEqual(withoutTurnless.turnlessToolCounts, {});

    const report = offlineMod.buildOfflineReport([withTurnless, withoutTurnless], [], [], [agyWithTurnless]);
    const claudeUsage = report.hosts.claude.turnlessUsage;
    assert.equal(claudeUsage.sessionsUsingTurnless, 1);
    assert.equal(claudeUsage.turnlessCalls, 3);
    assert.deepEqual(Object.keys(claudeUsage.toolCounts), ['batch_search', 'batch_read']);
    assert.equal(claudeUsage.withTurnless.sessions, 1);
    assert.equal(claudeUsage.withTurnless.avgToolTurnsPerSession, 2);
    assert.equal(claudeUsage.withTurnless.avgToolCallsPerTurn, 1.5);
    assert.equal(claudeUsage.withoutTurnless.sessions, 1);
    assert.equal(claudeUsage.withoutTurnless.avgMissedBatchableCallsPerSession, 1);
    assert.equal(claudeUsage.withoutTurnless.missedBatchablePct, 50);
    assert.deepEqual(report.combined.turnlessUsage.toolCounts, { batch_search: 2, batch_read: 1, batch_check: 1 });
    assert.equal(report.combined.turnlessUsage.sessionsUsingTurnless, 2);
    assert.doesNotThrow(() => offlineMod.assertSanitizedReport(JSON.stringify(report)));
  });

  it('parses Codex rollout and Antigravity transcript JSONL sessions safely', () => {
    const codexLines = [
      JSON.stringify({ type: 'event_msg', payload: { type: 'task_started' } }),
      JSON.stringify({
        type: 'response_item',
        payload: { type: 'custom_tool_call', name: 'exec', arguments: JSON.stringify({ cmd: 'git log -n 5' }) },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: { type: 'function_call', name: 'exec', arguments: 'npm test' },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: { type: 'function_call_output', output: 'y'.repeat(9000) },
      }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'task_started' } }),
      JSON.stringify({
        type: 'response_item',
        payload: { type: 'function_call', name: 'exec_command', arguments: 'npm run typecheck' },
      }),
    ];

    const codexRes = offlineMod.analyzeCodexLines(codexLines);
    assert.equal(codexRes.host, 'codex');
    assert.equal(codexRes.totalToolCalls, 3);
    assert.equal(codexRes.oversizedToolOutputs, 1);
    assert.equal(codexRes.burstBreakdown.checkBursts, 1);

    const agyLines = [
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'read_file', args: { Path: 'src/a.ts' } }],
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'read_file', args: { Path: 'src/b.ts' } }],
      }),
      JSON.stringify({
        type: 'GENERIC',
        source: 'TOOL',
        content: 'w'.repeat(8500),
      }),
    ];

    const agyRes = offlineMod.analyzeAntigravityLines(agyLines);
    assert.equal(agyRes.host, 'antigravity');
    assert.equal(agyRes.totalToolCalls, 2);
    assert.equal(agyRes.burstBreakdown.readBursts, 1);
    assert.equal(agyRes.oversizedToolOutputs, 1);

    const report = offlineMod.buildOfflineReport([], [], [codexRes], [agyRes]);
    assert.equal(report.hosts.codex.sessionsAnalyzed, 1);
    assert.equal(report.hosts.antigravity.sessionsAnalyzed, 1);
    assert.doesNotThrow(() => offlineMod.assertSanitizedReport(JSON.stringify(report)));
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

  it('classifies cd/Set-Location prefixed commands and PowerShell tool invocations', () => {
    const lines = [
      // Cold-start orientation via PowerShell + cd-prefixed git status (turns 0..1)
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'ps1',
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'p1', name: 'PowerShell', input: { command: 'Set-Location "D:/work/my app"; Get-ChildItem' } },
          ],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'ps2',
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'p2', name: 'Bash', input: { command: 'cd "D:/work/my app" && git status --short' } },
          ],
        },
      }),
      // Read-only git search burst with cd /d and quoted git -C path (turns 2..3)
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'ps3',
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'p3', name: 'Bash', input: { command: 'cd /d D:\\work\\repo && git diff --stat' } },
          ],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'ps4',
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'p4', name: 'PowerShell', input: { command: 'git -C "D:/work/my app" log -n 5 --oneline' } },
          ],
        },
      }),
      // Edit + cd-prefixed PowerShell verification command (turns 4..5)
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'ps5',
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'p5', name: 'Edit', input: { file_path: 'src/a.ts' } },
          ],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'ps6',
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'p6', name: 'PowerShell', input: { command: 'Set-Location -Path \'D:/work/my app\'; npm run typecheck' } },
          ],
        },
      }),
      // Multi-check burst across cd-prefixed Bash and PowerShell (turns 6..7)
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'ps7',
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'p7', name: 'Bash', input: { command: 'cd "D:/work/repo" && npm test' } },
          ],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'ps8',
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'p8', name: 'PowerShell', input: { command: 'cd D:/work/repo; npm run lint' } },
          ],
        },
      }),
      // Negative controls: unsafe redirection, bare cd, and mixed non-readonly segment must stay unbatched
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'ps9',
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'p9', name: 'Bash', input: { command: 'cd "D:/work/repo" && git status > out.txt' } },
            { type: 'tool_use', id: 'p10', name: 'Bash', input: { command: 'cd "D:/work/repo"' } },
            { type: 'tool_use', id: 'p11', name: 'Bash', input: { command: 'cd "D:/work/repo" && rm -rf tmp && git status' } },
          ],
        },
      }),
    ];

    const res = offlineMod.analyzeClaudeLines(lines);
    assert.equal(res.totalToolCalls, 11);
    assert.equal(res.burstBreakdown.coldStartBursts, 1);
    assert.equal(res.burstBreakdown.searchBursts, 1);
    assert.equal(res.burstBreakdown.editVerifyBursts, 1);
    assert.equal(res.burstBreakdown.checkBursts, 1);
    assert.equal(res.batchableCalls, 8);
    assert.equal(res.projectedTurnlessCalls, 6);
    assert.equal(res.callsSaved, 5);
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

    const claudeCmd = liveAbMod.buildLiveArmCommand({
      host: 'claude',
      prompt: 'test prompt',
      mcpConfigPath: '/tmp/mcp.json',
      systemPrompt: 'sys',
    });
    assert.equal(claudeCmd.bin, 'claude');
    assert.ok(claudeCmd.args.includes('--append-system-prompt'));

    const codexCmd = liveAbMod.buildLiveArmCommand({
      host: 'codex',
      prompt: 'test prompt',
      mcpConfigPath: '/tmp/mcp.json',
      systemPrompt: 'sys',
    });
    assert.equal(codexCmd.bin, 'codex');
    assert.equal(codexCmd.args[0], 'exec');
    assert.ok(codexCmd.args.includes('-s'));
    assert.ok(codexCmd.args.includes('workspace-write'));
    assert.ok(codexCmd.args.includes('--ephemeral'));
    assert.match(codexCmd.args[codexCmd.args.length - 1], /sys/);
    assert.match(codexCmd.args[codexCmd.args.length - 1], /test prompt/);

    const codexParsed = liveAbMod.parseHostJsonOutput(
      'codex',
      [
        JSON.stringify({ type: 'thread.started', thread_id: 't1' }),
        JSON.stringify({ type: 'turn.started' }),
        JSON.stringify({
          type: 'item.completed',
          item: { id: 'tc1', type: 'mcp_tool_call', tool: ' batch_search ' },
        }),
        JSON.stringify({
          type: 'item.completed',
          item: { id: 'cmd1', type: 'command_execution', command: 'npm test' },
        }),
        JSON.stringify({
          type: 'item.completed',
          item: { id: 'm1', type: 'agent_message', text: 'codex done' },
        }),
        JSON.stringify({
          type: 'turn.completed',
          usage: { input_tokens: 900, cached_input_tokens: 300, output_tokens: 120 },
        }),
      ].join('\n'),
    );
    assert.equal(codexParsed.resultText, 'codex done');
    assert.equal(codexParsed.isError, false);
    assert.equal(codexParsed.numTurns, 1);
    assert.equal(codexParsed.inputTokens, 900);
    assert.equal(codexParsed.cacheReadInputTokens, 300);
    assert.equal(codexParsed.outputTokens, 120);
    assert.deepEqual(codexParsed.toolCallCounts, {
      batch_search: 1,
      command_execution: 1,
    });

    assert.match(liveAbMod.TURN_ROUTING_INSTRUCTIONS, /batch_search/);
    assert.match(liveAbMod.TURN_ROUTING_INSTRUCTIONS, /batch_outline/);
    assert.match(liveAbMod.TURN_ROUTING_INSTRUCTIONS, /batch_read/);
    assert.match(liveAbMod.TURN_ROUTING_INSTRUCTIONS, /batch_edit/);
    assert.match(liveAbMod.TURN_ROUTING_INSTRUCTIONS, /batch_check/);

    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'turnless-codex-home-'));
    try {
      const srcCodex = path.join(tmpBase, 'src-codex');
      const targetTurnless = path.join(tmpBase, 'dst-turnless');
      const targetControl = path.join(tmpBase, 'dst-control');
      fs.mkdirSync(srcCodex, { recursive: true });
      fs.writeFileSync(path.join(srcCodex, 'auth.json'), '{"tokens":{"access":"demo"}}', 'utf8');

      liveAbMod.prepareIsolatedCodexHome({
        sourceCodexHome: srcCodex,
        targetCodexHome: targetTurnless,
        serverEntryPath: '/opt/turnless/server.mjs',
      });
      assert.equal(fs.readFileSync(path.join(targetTurnless, 'auth.json'), 'utf8'), '{"tokens":{"access":"demo"}}');
      assert.match(fs.readFileSync(path.join(targetTurnless, 'config.toml'), 'utf8'), /\[mcp_servers\.turnless\]/);

      liveAbMod.prepareIsolatedCodexHome({
        sourceCodexHome: srcCodex,
        targetCodexHome: targetControl,
      });
      assert.equal(fs.existsSync(path.join(targetControl, 'auth.json')), true);
      assert.equal(fs.existsSync(path.join(targetControl, 'config.toml')), false);
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it('wires --claude on MCP config, parses stream-json tool calls, supports dual-server args, and aggregates repeat dispersion', () => {
    const claudeMcp = liveAbMod.buildMcpConfigPayload({
      host: 'claude',
      serverEntryPath: '/opt/turnless/server.mjs',
    });
    assert.deepEqual(claudeMcp.mcpServers.turnless, {
      command: 'node',
      args: ['/opt/turnless/server.mjs', '--claude'],
    });

    const claudeOptOutMcp = liveAbMod.buildMcpConfigPayload({
      host: 'claude',
      serverEntryPath: '/opt/turnless/server.mjs',
      claudeMode: false,
    });
    assert.deepEqual(claudeOptOutMcp.mcpServers.turnless.args, ['/opt/turnless/server.mjs']);

    const codexMcp = liveAbMod.buildMcpConfigPayload({
      host: 'codex',
      serverEntryPath: '/opt/turnless/server.mjs',
    });
    assert.deepEqual(codexMcp.mcpServers.turnless.args, ['/opt/turnless/server.mjs']);

    assert.deepEqual(liveAbMod.buildMcpConfigPayload({ host: 'claude' }), { mcpServers: {} });

    const claudeCmd = liveAbMod.buildLiveArmCommand({
      host: 'claude',
      prompt: 'audit symbols',
      mcpConfigPath: '/tmp/mcp.json',
      systemPrompt: 'snapshot',
    });
    const outFmtIdx = claudeCmd.args.indexOf('--output-format');
    assert.equal(claudeCmd.args[outFmtIdx + 1], 'stream-json');
    assert.ok(claudeCmd.args.includes('--verbose'));

    const streamStdout = [
      JSON.stringify({ type: 'system', subtype: 'init' }),
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'm1',
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'tu1', name: 'mcp__turnless__batch_outline', input: {} },
            { type: 'tool_use', id: 'tu2', name: 'mcp__turnless__batch_read', input: {} },
          ],
        },
      }),
      // Duplicate id tu2 should not be double-counted
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'm1',
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'tu2', name: 'mcp__turnless__batch_read', input: {} },
            { type: 'tool_use', id: 'tu3', name: 'Read', input: {} },
          ],
        },
      }),
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        num_turns: 4,
        duration_ms: 9100,
        total_cost_usd: 1.25,
        result: 'done',
        usage: { input_tokens: 100, output_tokens: 450, cache_read_input_tokens: 185000 },
      }),
    ].join('\n');

    const parsedStream = liveAbMod.parseClaudeJsonOutput(streamStdout);
    assert.equal(parsedStream.resultText, 'done');
    assert.equal(parsedStream.numTurns, 4);
    assert.equal(parsedStream.totalCostUsd, 1.25);
    assert.equal(parsedStream.cacheReadInputTokens, 185000);
    assert.deepEqual(parsedStream.toolCallCounts, {
      mcp__turnless__batch_outline: 1,
      mcp__turnless__batch_read: 1,
      Read: 1,
    });

    const parsedCli = liveAbMod.parseLiveAbCliArgs([
      '--baseline-server',
      'base.mjs',
      '--candidate-server',
      'cand.mjs',
      '--claude',
      '--repeats',
      '3',
      '--max-budget-usd',
      '48',
      '--tasks',
      't1-symbol-audit,t4-multi-check-triage',
    ]);
    assert.equal(parsedCli.baselineServerEntryPath, 'base.mjs');
    assert.equal(parsedCli.candidateServerEntryPath, 'cand.mjs');
    assert.equal(parsedCli.claudeMode, true);
    assert.equal(parsedCli.repeats, 3);
    assert.equal(parsedCli.maxBudgetUsd, 48);
    assert.deepEqual(parsedCli.tasks, ['t1-symbol-audit', 't4-multi-check-triage']);

    assert.equal(liveAbMod.parseLiveAbCliArgs([]).repeats, 3);
    assert.throws(() => liveAbMod.parseLiveAbCliArgs(['--repeats', '0']));
    assert.throws(() => liveAbMod.parseLiveAbCliArgs(['--max-budget-usd', '-5']));
    assert.throws(() => liveAbMod.parseLiveAbCliArgs(['--baseline-server']));
    assert.throws(() => liveAbMod.parseLiveAbCliArgs(['--baseline-server', '--candidate-server', 'cand.mjs']));
    assert.throws(() => liveAbMod.parseLiveAbCliArgs(['--timeout-ms', 'abc']));
    assert.throws(() => liveAbMod.parseLiveAbCliArgs(['--tasks', 't1']));
    assert.throws(() => liveAbMod.parseLiveAbCliArgs(['--repeat', '1']));

    // Fail closed when stream-json is truncated without a result event or contains only an error/primitive
    const truncatedStream = [
      JSON.stringify({ type: 'system', subtype: 'init' }),
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'm1',
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'tu1', name: 'mcp__turnless__batch_read', input: {} }],
        },
      }),
    ].join('\n');
    const parsedTruncated = liveAbMod.parseClaudeJsonOutput(truncatedStream);
    assert.equal(parsedTruncated.isError, true);
    assert.deepEqual(parsedTruncated.toolCallCounts, { mcp__turnless__batch_read: 1 });
    assert.equal(liveAbMod.parseClaudeJsonOutput(JSON.stringify({ type: 'error', message: 'boom' })).isError, true);
    assert.equal(liveAbMod.parseClaudeJsonOutput(JSON.stringify('ok')).isError, true);

    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'turnless-prompt-test-'));
    try {
      fixtureMod.createFixtureRepo(tmpRepo, { initGit: false });
      const abBasePrompt = liveAbMod.buildArmSystemPrompt({
        comparisonMode: 'ab-servers',
        arm: 'baseline',
        repoDir: tmpRepo,
      });
      const abCandPrompt = liveAbMod.buildArmSystemPrompt({
        comparisonMode: 'ab-servers',
        arm: 'candidate',
        repoDir: tmpRepo,
      });
      assert.equal(abBasePrompt, abCandPrompt);
      assert.doesNotMatch(abBasePrompt, /Turnless MCP routing rules:/);
      assert.match(abBasePrompt, /\[turnless workspace snapshot/);

      assert.equal(
        liveAbMod.buildArmSystemPrompt({ comparisonMode: 'control-vs-turnless', arm: 'baseline', repoDir: tmpRepo }),
        undefined,
      );
      const turnlessPrompt = liveAbMod.buildArmSystemPrompt({
        comparisonMode: 'control-vs-turnless',
        arm: 'candidate',
        repoDir: tmpRepo,
      });
      assert.match(turnlessPrompt, /Turnless MCP routing rules:/);
    } finally {
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }

    const disp = liveAbMod.computeDispersion([4, 6, 8]);
    assert.equal(disp.count, 3);
    assert.equal(disp.mean, 6);
    assert.equal(disp.median, 6);
    assert.equal(disp.min, 4);
    assert.equal(disp.max, 8);
    assert.equal(disp.stddev, 2);

    const makeRun = (repeatIndex, numTurns, totalCostUsd, cacheReadInputTokens, counts) => ({
      repeatIndex,
      passed: true,
      numTurns,
      durationMs: 10000,
      totalCostUsd,
      inputTokens: 10,
      outputTokens: 500,
      cacheReadInputTokens,
      toolCalls: liveAbMod.summarizeToolCalls(counts),
    });

    const report = liveAbMod.buildLiveAbReport({
      host: 'claude',
      comparisonMode: 'ab-servers',
      claudeMode: true,
      repeats: 3,
      armLabels: { baseline: 'baseline-claude', candidate: 'candidate-claude' },
      taskRuns: [
        {
          taskId: 't1-symbol-audit',
          baselineRuns: [
            makeRun(0, 6, 1.4, 200000, { mcp__turnless__batch_search: 1, Read: 3 }),
            makeRun(1, 5, 1.3, 190000, { mcp__turnless__batch_search: 1, Read: 3 }),
            makeRun(2, 7, 1.5, 210000, { mcp__turnless__batch_search: 1, Read: 3 }),
          ],
          candidateRuns: [
            makeRun(0, 4, 1.2, 180000, { mcp__turnless__batch_outline: 1, mcp__turnless__batch_read: 1 }),
            makeRun(1, 4, 1.2, 180000, { mcp__turnless__batch_outline: 1, mcp__turnless__batch_read: 1 }),
            makeRun(2, 4, 1.2, 180000, { mcp__turnless__batch_outline: 1, mcp__turnless__batch_read: 1 }),
          ],
        },
      ],
    });

    assert.equal(report.schemaVersion, 2);
    assert.equal(report.repeats, 3);
    assert.equal(report.summary.baselineTurns.mean, 6);
    assert.equal(report.summary.baselineTurns.stddev, 1);
    assert.equal(report.summary.candidateTurns.mean, 4);
    assert.equal(report.summary.costSavedUsdMean, 0.2);
    assert.equal(report.summary.baselineCacheReadInputTokens.mean, 200000);
    assert.equal(report.summary.candidateCacheReadInputTokens.mean, 180000);
    assert.equal(report.summary.baselineToolCalls.readOutlineRate, 0);
    assert.equal(report.summary.candidateToolCalls.readOutlineRate, 1);
    assert.equal(report.summary.readOutlineRateDelta, 1);
    assert.equal(report.summary.repeatTotals.length, 3);
    assert.doesNotThrow(() => offlineMod.assertSanitizedReport(JSON.stringify(report)));
  });
});
