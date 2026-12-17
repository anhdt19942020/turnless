import { ChildProcess, spawn } from 'node:child_process';

export interface ExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** Bytes the process wrote, including any middle part dropped from `stdout`. */
  stdoutTotalBytes: number;
  stderrTotalBytes: number;
  /** True when stdout or stderr exceeded the byte cap and its middle was replaced by a marker. */
  truncated: boolean;
  /** True when the program never ran (spawn threw or emitted an error), so `exitCode` is not the program's own. */
  failedToStart: boolean;
  durationMs: number;
  timedOut: boolean;
}

export interface ExecOptions {
  cwd: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  shell?: boolean;
}

const DEFAULT_MAX_OUTPUT_BYTES = 128 * 1024;

/**
 * Collects one output stream under a byte cap. Failures are usually printed last, so when the cap is hit
 * the first half and the most recent half are kept and the middle is dropped.
 */
class BoundedOutput {
  private readonly headLimit: number;
  private readonly tailLimit: number;
  private readonly keepsTail: boolean;
  private readonly head: Buffer[] = [];
  private headBytes = 0;
  private tail: Buffer[] = [];
  private tailBytes = 0;
  totalBytes = 0;

  /** `keepsTail: false` keeps only the first `maxBytes`, for parsers that must never see a cut seam. */
  constructor(maxBytes: number, keepsTail: boolean) {
    this.keepsTail = keepsTail;
    this.headLimit = keepsTail ? Math.floor(maxBytes / 2) : maxBytes;
    this.tailLimit = maxBytes - this.headLimit;
  }

  get isTruncated(): boolean {
    return this.totalBytes > this.headLimit + this.tailLimit;
  }

  append(chunk: Buffer): void {
    this.totalBytes += chunk.length;
    const headRoom = Math.max(0, this.headLimit - this.headBytes);
    const headPart = chunk.subarray(0, headRoom);
    if (headPart.length > 0) {
      this.head.push(headPart);
      this.headBytes += headPart.length;
    }
    const rest = chunk.subarray(headPart.length);
    if (rest.length === 0 || !this.keepsTail) return;

    this.tail.push(rest);
    this.tailBytes += rest.length;
    while (this.tailBytes > this.tailLimit) {
      const first = this.tail[0]!;
      const excess = this.tailBytes - this.tailLimit;
      if (first.length <= excess) {
        this.tail.shift();
        this.tailBytes -= first.length;
        continue;
      }
      this.tail[0] = first.subarray(excess);
      this.tailBytes -= excess;
    }
  }

  text(): string {
    // Decode uncut output in one piece: a multi-byte character can straddle the head/tail boundary.
    if (!this.isTruncated || !this.keepsTail) return Buffer.concat([...this.head, ...this.tail]).toString('utf8');
    const headText = Buffer.concat(this.head).toString('utf8');
    const tailText = Buffer.concat(this.tail).toString('utf8');
    const omitted = this.totalBytes - this.headBytes - this.tailBytes;
    return `${headText}\n[... ${omitted} bytes omitted ...]\n${tailText}`;
  }
}

/**
 * One-line notice for output whose middle was dropped, or an empty string when nothing was cut.
 */
export function describeTruncation(res: ExecResult): string {
  if (!res.truncated) return '';
  return `[output truncated: stdout ${res.stdoutTotalBytes} bytes, stderr ${res.stderrTotalBytes} bytes total; middle omitted, head and tail kept]`;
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

function collectChildResult(
  child: ChildProcess,
  timeoutMs: number,
  maxBytes: number,
  keepsTail: boolean,
): Promise<ExecResult> {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    const stdout = new BoundedOutput(maxBytes, keepsTail);
    const stderr = new BoundedOutput(maxBytes, keepsTail);
    let timedOut = false;
    let settled = false;
    let failedToStart = false;

    const finish = (exitCode: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode,
        stdout: stdout.text(),
        stderr: stderr.text(),
        stdoutTotalBytes: stdout.totalBytes,
        stderrTotalBytes: stderr.totalBytes,
        truncated: stdout.isTruncated || stderr.isTruncated,
        failedToStart,
        durationMs: Date.now() - startedAt,
        timedOut,
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child, () => finish(null));
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => stdout.append(chunk));
    child.stderr?.on('data', (chunk: Buffer) => stderr.append(chunk));

    child.on('error', (err) => {
      // Without a pid the program never ran (ENOENT, EACCES); a later error is about signalling a live child.
      failedToStart = child.pid === undefined;
      stderr.append(Buffer.from(err.message));
      finish(1);
    });

    child.on('close', (code) => {
      finish(code);
    });
  });
}

/**
 * spawn() throws synchronously on some invalid input (a NUL byte in the command, a bad option). Report that as
 * a failed run like an async spawn error, so callers that already wrote files still report what they did.
 */
function spawnOrFailure(start: () => ChildProcess): ChildProcess | ExecResult {
  try {
    return start();
  } catch (err) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: `failed to start: ${err instanceof Error ? err.message : String(err)}`,
      stdoutTotalBytes: 0,
      stderrTotalBytes: 0,
      truncated: false,
      failedToStart: true,
      durationMs: 0,
      timedOut: false,
    };
  }
}

/**
 * Execute a shell command with strict timeout, process-tree cleanup, and bounded output. Command logs put
 * failures last, so over the cap the head and tail are kept and the middle is replaced by a marker.
 */
export function execCommand(command: string, opts: ExecOptions): Promise<ExecResult> {
  const isWin = process.platform === 'win32';
  const child = spawnOrFailure(() => spawn(command, {
    cwd: opts.cwd,
    shell: opts.shell ?? true,
    detached: !isWin,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  }));
  if (!(child instanceof ChildProcess)) return Promise.resolve(child);
  return collectChildResult(child, opts.timeoutMs ?? 60000, opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES, true);
}

/**
 * Run a program without a shell. Output over the cap keeps only its head: rg and git results are parsed
 * line by line, and a head/tail seam could forge a match line.
 */
export function execArgs(
  cmd: string,
  args: string[],
  opts: { cwd: string; timeoutMs?: number; maxOutputBytes?: number; env?: Readonly<Record<string, string>> },
): Promise<ExecResult> {
  const child = spawnOrFailure(() => spawn(cmd, args, {
    cwd: opts.cwd,
    env: opts.env ? { ...process.env, ...opts.env } : process.env,
    shell: false,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  }));
  if (!(child instanceof ChildProcess)) return Promise.resolve(child);
  return collectChildResult(child, opts.timeoutMs ?? 15000, opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES, false);
}
