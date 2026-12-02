import { buildWorkspaceSnapshot } from '../snapshot/snapshot.js';
import { readStdinFailOpen, resolveHookCwd } from './stdin-utils.js';

async function main(): Promise<void> {
  try {
    const raw = await readStdinFailOpen();
    const cwd = resolveHookCwd(raw, true);
    const snapshot = buildWorkspaceSnapshot(cwd);
    const output = {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: snapshot,
          },
        },
      ],
    };
    process.stdout.write(`${JSON.stringify(output)}\n`);
  } catch {
    // Never block Antigravity session startup on hook errors.
  }
  process.exitCode = 0;
}

void main();
