import { type ChildProcess, spawn } from 'node:child_process';

export interface ExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
}

export interface ExecOptions {
  cwd: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  shell?: boolean;
}

function killProcessTree(child: ChildProcess, onDone: () => void): void {
  const pid = child.pid;
  if (!pid) {
    onDone();
    return;
  }

  if (process.platform === 'win32') {
    let finished = false;
    const doneOnce = (): void => {
      if (finished) return;
      finished = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore if already exited
      }
      onDone();
    };
    const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    const fallback = setTimeout(doneOnce, 500);
    killer.on('close', () => {
      clearTimeout(fallback);
      doneOnce();
    });
    killer.on('error', () => {
      clearTimeout(fallback);
      doneOnce();
    });
    return;
  }

  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      // process already exited
    }
  }
  setTimeout(onDone, 150);
}

/**
 * Execute a shell command with strict timeout, process-tree cleanup, and bounded output.
 */
export function execCommand(command: string, opts: ExecOptions): Promise<ExecResult> {
  const timeoutMs = opts.timeoutMs ?? 60000;
  const maxBytes = opts.maxOutputBytes ?? 128 * 1024;
  const startedAt = Date.now();

  return new Promise((resolve) => {
    const isWin = process.platform === 'win32';
    const child = spawn(command, {
      cwd: opts.cwd,
      shell: opts.shell ?? true,
      detached: !isWin,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let timedOut = false;
    let settled = false;

    const finish = (exitCode: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        durationMs: Date.now() - startedAt,
        timedOut,
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child, () => finish(null));
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutBytes >= maxBytes) return;
      const slice = chunk.subarray(0, maxBytes - stdoutBytes);
      stdoutChunks.push(slice);
      stdoutBytes += slice.length;
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBytes >= maxBytes) return;
      const slice = chunk.subarray(0, maxBytes - stderrBytes);
      stderrChunks.push(slice);
      stderrBytes += slice.length;
    });

    child.on('error', (err) => {
      stderrChunks.push(Buffer.from(err.message));
      finish(1);
    });

    child.on('close', (code) => {
      finish(code);
    });
  });
}

export function execArgs(
  cmd: string,
  args: string[],
  opts: { cwd: string; timeoutMs?: number; maxOutputBytes?: number },
): Promise<ExecResult> {
  const timeoutMs = opts.timeoutMs ?? 15000;
  const maxBytes = opts.maxOutputBytes ?? 128 * 1024;
  const startedAt = Date.now();

  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let timedOut = false;
    let settled = false;

    const finish = (exitCode: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        durationMs: Date.now() - startedAt,
        timedOut,
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child, () => finish(null));
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutBytes >= maxBytes) return;
      const slice = chunk.subarray(0, maxBytes - stdoutBytes);
      stdoutChunks.push(slice);
      stdoutBytes += slice.length;
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBytes >= maxBytes) return;
      const slice = chunk.subarray(0, maxBytes - stderrBytes);
      stderrChunks.push(slice);
      stderrBytes += slice.length;
    });

    child.on('error', (err) => {
      stderrChunks.push(Buffer.from(err.message));
      finish(1);
    });

    child.on('close', (code) => {
      finish(code);
    });
  });
}
