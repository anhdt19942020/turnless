export function readStdinFailOpen(timeoutMs = 250): Promise<string> {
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

export function resolveHookCwd(raw: string, preferWorkspaceArrays = false): string {
  const trimmed = raw.trim();
  if (!trimmed) return process.cwd();

  try {
    const parsed = JSON.parse(trimmed) as {
      cwd?: unknown;
      workspace_roots?: unknown;
      workspacePaths?: unknown;
    };
    if (preferWorkspaceArrays && parsed) {
      for (const arr of [parsed.workspace_roots, parsed.workspacePaths]) {
        if (Array.isArray(arr) && typeof arr[0] === 'string' && arr[0].trim().length > 0) {
          return arr[0].trim();
        }
      }
    }
    if (parsed && typeof parsed.cwd === 'string' && parsed.cwd.trim().length > 0) {
      return parsed.cwd.trim();
    }
    if (!preferWorkspaceArrays && parsed) {
      for (const arr of [parsed.workspacePaths, parsed.workspace_roots]) {
        if (Array.isArray(arr) && typeof arr[0] === 'string' && arr[0].trim().length > 0) {
          return arr[0].trim();
        }
      }
    }
  } catch {
    // Fail open on malformed hook stdin payloads.
  }
  return process.cwd();
}
