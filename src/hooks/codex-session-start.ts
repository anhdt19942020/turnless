import { buildWorkspaceSnapshot } from '../snapshot/snapshot.js';
import { readStdinFailOpen, resolveHookCwd } from './stdin-utils.js';

async function main(): Promise<void> {
  try {
    const raw = await readStdinFailOpen();
    const cwd = resolveHookCwd(raw);
    const snapshot = buildWorkspaceSnapshot(cwd);
    process.stdout.write(`${snapshot}\n`);
  } catch {
    // Never block Codex session startup on hook errors.
  }
  process.exitCode = 0;
}

void main();
