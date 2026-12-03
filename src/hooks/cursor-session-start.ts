import { buildWorkspaceSnapshot } from '../snapshot/snapshot.js';
import { readStdinFailOpen, resolveHookCwd } from './stdin-utils.js';

async function main(): Promise<void> {
  try {
    const raw = await readStdinFailOpen();
    const cwd = resolveHookCwd(raw, true);
    const snapshot = buildWorkspaceSnapshot(cwd);
    process.stdout.write(`${JSON.stringify({ additional_context: snapshot })}\n`);
  } catch {
    // Never block Cursor session startup on hook errors.
  }
  process.exitCode = 0;
}

void main();
