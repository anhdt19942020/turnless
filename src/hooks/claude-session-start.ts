import { buildWorkspaceSnapshot } from '../snapshot/snapshot.js';

interface ClaudeSessionStartInput {
  cwd?: unknown;
}

function readStdinFailOpen(timeoutMs = 250): Promise<string> {
  if (process.stdin.isTTY) {
    return Promise.resolve('');
  }

  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let settled = false;

    const finish = (value: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.removeListener('data', onData);
      process.stdin.removeListener('end', onEnd);
      process.stdin.removeListener('error', onError);
      process.stdin.pause();
      resolve(value);
    };

    const onData = (chunk: Buffer | string): void => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
    };

    const onEnd = (): void => {
      finish(Buffer.concat(chunks).toString('utf8'));
    };

    const onError = (): void => {
      finish('');
    };

    const timer = setTimeout(() => {
      finish(Buffer.concat(chunks).toString('utf8'));
    }, timeoutMs);
    timer.unref();

    process.stdin.on('data', onData);
    process.stdin.on('end', onEnd);
    process.stdin.on('error', onError);
    process.stdin.resume();
  });
}

function resolveCwdFromInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return process.cwd();

  try {
    const parsed = JSON.parse(trimmed) as ClaudeSessionStartInput;
    if (parsed && typeof parsed.cwd === 'string' && parsed.cwd.trim().length > 0) {
      return parsed.cwd.trim();
    }
  } catch {
    // Fail open on malformed hook stdin payloads.
  }
  return process.cwd();
}

async function main(): Promise<void> {
  try {
    const raw = await readStdinFailOpen();
    const cwd = resolveCwdFromInput(raw);
    const snapshot = buildWorkspaceSnapshot(cwd);
    const output = {
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext: snapshot,
      },
    };
    process.stdout.write(`${JSON.stringify(output)}\n`);
  } catch {
    // Never block Claude Code session startup on hook errors.
  }
  process.exitCode = 0;
}

void main();
