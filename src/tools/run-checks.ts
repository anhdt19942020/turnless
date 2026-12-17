import { capOutput, clampMaxChars, clipKeepingTitleAndTail, clipLongLine } from '../core/budget.js';
import { describeTruncation, execCommand, type ExecResult } from '../core/process.js';
import { checkCommandSafety, resolveRootCwd, resolveSafePath } from '../core/safety.js';
import type { McpToolDefinition, ToolCallResult, ToolHandlerContext } from '../mcp/server.js';

interface CommandEntryInput {
  name?: string;
  command: string;
  cwd?: string;
  timeoutSec?: number;
}

interface ValidatedCommand {
  index: number;
  name: string;
  command: string;
  resolvedCwd: string;
  timeoutMs: number;
}

const MAX_COMMANDS = 12;
const DEFAULT_CONCURRENCY = 4;
const MAX_CONCURRENCY = 8;
const DEFAULT_TIMEOUT_SEC = 60;
const MIN_TIMEOUT_MS = 50;
const MAX_TIMEOUT_MS = 300_000;
const COMPACT_FAILURE_TAIL_LINES = 20;
// 20 tail lines at this width stay well inside the default 8000-char budget.
const MAX_FAILURE_LINE_CHARS = 300;

function errorResult(message: string): ToolCallResult {
  return {
    content: [{ type: 'text', text: message }],
    isError: true,
  };
}

function toTimeoutMs(rawSec: unknown, fallbackMs: number): { ok: true; ms: number } | { ok: false; error: string } {
  if (rawSec === undefined) {
    return { ok: true, ms: fallbackMs };
  }
  if (typeof rawSec !== 'number' || !Number.isFinite(rawSec) || rawSec <= 0) {
    return { ok: false, error: 'timeoutSec must be a positive number' };
  }
  return {
    ok: true,
    ms: Math.min(Math.max(Math.round(rawSec * 1000), MIN_TIMEOUT_MS), MAX_TIMEOUT_MS),
  };
}

function formatCompactFailure(name: string, res: ExecResult): string {
  const status = res.timedOut ? `TIMED OUT` : `exit=${res.exitCode ?? 'null'}`;
  const truncation = describeTruncation(res);
  const header = `[FAIL] ${name} (${status}, ${res.durationMs}ms)${truncation ? `\n${truncation}` : ''}`;
  const combined = [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join('\n');
  if (combined.length === 0) return header;

  const lines = combined.split(/\r?\n/);
  const errorLines = lines.filter((line) => /error|fail|exception|assert|err!|timed out/i.test(line));
  const tailLines = lines.slice(-COMPACT_FAILURE_TAIL_LINES);
  const selected = tailLines.length >= lines.length || errorLines.length === 0
    ? tailLines
    : [...new Set([...errorLines.slice(-8), ...tailLines.slice(-12)])];

  return `${header}\n${selected.map((line) => clipLongLine(line, MAX_FAILURE_LINE_CHARS)).join('\n')}`;
}

function formatFullEntry(name: string, res: ExecResult): string {
  const passed = !res.timedOut && res.exitCode === 0;
  const tag = passed ? 'PASS' : 'FAIL';
  const meta = passed
    ? `${res.durationMs}ms`
    : `${res.timedOut ? 'TIMED OUT' : `exit=${res.exitCode ?? 'null'}`}, ${res.durationMs}ms`;
  const lines = [`[${tag}] ${name} (${meta})`];
  const truncation = describeTruncation(res);
  if (truncation) lines.push(truncation);
  if (res.stdout.trim().length > 0) {
    lines.push(`stdout:\n${res.stdout.trimEnd()}`);
  }
  if (res.stderr.trim().length > 0) {
    lines.push(`stderr:\n${res.stderr.trimEnd()}`);
  }
  return lines.join('\n');
}

/** Share the budget across full entries, cutting each from its middle so every command's last lines survive. */
function fitFullEntries(entries: readonly string[], budgetChars: number): readonly string[] {
  const separators = entries.length - 1;
  if (entries.join('\n').length <= budgetChars) return entries;
  const share = Math.max(0, Math.floor((budgetChars - separators) / entries.length));
  return entries.map((entry) => clipKeepingTitleAndTail(entry, share));
}

export const runChecksTool: McpToolDefinition = {
  name: 'batch_check',
  description:
    'Run 1..12 non-interactive shell commands concurrently with fail-closed safety checks, timeout cleanup, and compact or full output.',
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  inputSchema: {
    type: 'object',
    properties: {
      cwd: { type: 'string', description: 'Workspace root directory (defaults to server cwd).' },
      commands: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_COMMANDS,
        description: '1..12 commands as strings or { name?, command, cwd?, timeoutSec? } objects',
        items: {
          anyOf: [
            { type: 'string' },
            {
              type: 'object',
              properties: {
                name: { type: 'string' },
                command: { type: 'string' },
                cwd: { type: 'string' },
                timeoutSec: { type: 'number' },
              },
              required: ['command'],
            },
          ],
        },
      },
      command: { type: 'string', description: 'Single command shorthand for commands: [{ command }]' },
      concurrency: { type: 'integer', minimum: 1, maximum: MAX_CONCURRENCY },
      timeoutSec: { type: 'number' },
      outputMode: { type: 'string', enum: ['compact', 'full'] },
      maxChars: { type: 'number' },
    },
  },
  async handler(
    args: Record<string, unknown>,
    defaultCwd: string,
    context?: ToolHandlerContext,
  ): Promise<ToolCallResult> {
    if (args.commands !== undefined && !Array.isArray(args.commands)) {
      return errorResult('commands must be an array');
    }

    let rawCommands: unknown[] | null = null;
    if (Array.isArray(args.commands)) {
      rawCommands = args.commands;
    } else if (typeof args.command === 'string') {
      rawCommands = [{ command: args.command }];
    }

    if (!rawCommands || rawCommands.length === 0 || rawCommands.length > MAX_COMMANDS) {
      return errorResult(`Provide commands (1..${MAX_COMMANDS} entries) or command`);
    }

    const candidateCwds = rawCommands
      .map((entry) => (entry && typeof entry === 'object' && !Array.isArray(entry)
        ? (entry as Record<string, unknown>).cwd
        : undefined))
      .filter((c): c is string => typeof c === 'string');

    const rootRes = resolveRootCwd(args.cwd, defaultCwd, {
      multiWorkspace: context?.multiWorkspace,
      candidatePaths: candidateCwds,
    });
    if (!rootRes.ok) {
      return errorResult(rootRes.error);
    }
    const rootCwd = rootRes.cwd;

    if (args.concurrency !== undefined && (typeof args.concurrency !== 'number' || !Number.isFinite(args.concurrency))) {
      return errorResult('concurrency must be a finite number');
    }
    const concurrency = typeof args.concurrency === 'number'
      ? Math.min(Math.max(Math.floor(args.concurrency), 1), MAX_CONCURRENCY)
      : DEFAULT_CONCURRENCY;

    const defaultTimeoutRes = toTimeoutMs(args.timeoutSec, DEFAULT_TIMEOUT_SEC * 1000);
    if (!defaultTimeoutRes.ok) {
      return errorResult(defaultTimeoutRes.error);
    }

    const outputMode = args.outputMode ?? 'compact';
    if (outputMode !== 'compact' && outputMode !== 'full') {
      return errorResult('outputMode must be "compact" or "full"');
    }

    const maxChars = typeof args.maxChars === 'number' ? args.maxChars : undefined;

    // Pre-validate ALL command cwds and safety rules BEFORE executing any command
    const tasks: ValidatedCommand[] = [];
    for (let i = 0; i < rawCommands.length; i++) {
      const rawEntry = rawCommands[i];
      const entry = typeof rawEntry === 'string'
        ? ({ command: rawEntry } as CommandEntryInput)
        : (rawEntry as CommandEntryInput | null);
      if (!entry || typeof entry !== 'object' || typeof entry.command !== 'string') {
        return errorResult(`Invalid command entry at index ${i}`);
      }
      if (entry.name !== undefined && typeof entry.name !== 'string') {
        return errorResult(`Command name at index ${i} must be a string`);
      }

      const safety = checkCommandSafety(entry.command);
      if (!safety.allowed) {
        const label = entry.name?.trim() || `#${i + 1}`;
        return errorResult(`Blocked unsafe command (${label}, rule=${safety.rule ?? 'unknown'}): ${safety.reason ?? 'disallowed'}`);
      }

      let resolvedCwd = rootCwd;
      if (entry.cwd !== undefined) {
        const cwdCheck = resolveSafePath(rootCwd, entry.cwd);
        if (!cwdCheck.ok) {
          return errorResult(cwdCheck.error);
        }
        resolvedCwd = cwdCheck.resolved;
      }

      const cmdTimeoutRes = toTimeoutMs(entry.timeoutSec, defaultTimeoutRes.ms);
      if (!cmdTimeoutRes.ok) {
        return errorResult(`Invalid timeoutSec on command #${i + 1}: ${cmdTimeoutRes.error}`);
      }

      tasks.push({
        index: i,
        name: entry.name?.trim() || entry.command,
        command: entry.command,
        resolvedCwd,
        timeoutMs: cmdTimeoutRes.ms,
      });
    }

    // Bounded worker-pool concurrency
    const results: ExecResult[] = new Array(tasks.length);
    let nextIdx = 0;
    const wallStart = Date.now();

    const worker = async (): Promise<void> => {
      while (nextIdx < tasks.length) {
        const currentIdx = nextIdx++;
        const task = tasks[currentIdx]!;
        results[currentIdx] = await execCommand(task.command, {
          cwd: task.resolvedCwd,
          timeoutMs: task.timeoutMs,
        });
      }
    };

    const workerCount = Math.min(concurrency, tasks.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    const wallMs = Date.now() - wallStart;

    let passedCount = 0;
    const formatted: string[] = [];

    for (let i = 0; i < tasks.length; i++) {
      const task = tasks[i]!;
      const res = results[i]!;
      const passed = !res.timedOut && res.exitCode === 0;
      if (passed) passedCount++;

      if (outputMode === 'full') {
        formatted.push(formatFullEntry(task.name, res));
      } else if (passed) {
        formatted.push(`[PASS] ${task.name} (${res.durationMs}ms)`);
      } else {
        formatted.push(formatCompactFailure(task.name, res));
      }
    }

    const failedCount = tasks.length - passedCount;
    const header = `Checks: ${passedCount}/${tasks.length} passed (${failedCount} failed, ${wallMs}ms wall)`;
    const entries = outputMode === 'full'
      ? fitFullEntries(formatted, clampMaxChars(maxChars) - header.length - 1)
      : formatted;
    const summary = `${header}\n${entries.join('\n')}`;
    const capped = capOutput(summary, maxChars);

    return {
      content: [{ type: 'text', text: capped.text }],
      isError: failedCount > 0,
    };
  },
};
