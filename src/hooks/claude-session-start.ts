import { buildWorkspaceSnapshot } from '../snapshot/snapshot.js';
import { readStdinFailOpen, resolveHookCwd } from './stdin-utils.js';

async function main(): Promise<void> {
  try {
    const raw = await readStdinFailOpen();
    const cwd = resolveHookCwd(raw);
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
