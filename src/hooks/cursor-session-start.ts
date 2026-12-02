import { buildWorkspaceSnapshot } from '../snapshot/snapshot.js';

interface CursorSessionStartInput {
  workspace_roots?: unknown;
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
    const parsed = JSON.parse(trimmed) as CursorSessionStartInput;
    if (parsed && Array.isArray(parsed.workspace_roots)) {
      const firstRoot = parsed.workspace_roots[0];
      if (typeof firstRoot === 'string' && firstRoot.trim().length > 0) {
        return firstRoot.trim();
      }
    }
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
    process.stdout.write(`${JSON.stringify({ additional_context: snapshot })}\n`);
  } catch {
    // Never block Cursor session startup on hook errors.
  }
  process.exitCode = 0;
}

void main();
