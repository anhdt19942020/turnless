import { buildWorkspaceSnapshot } from '../snapshot/snapshot.js';
import { applyEditsTool } from '../tools/apply-edits.js';
import { batchSearchTool } from '../tools/batch-search.js';
import { outlineTool } from '../tools/outline.js';
import { readRangesTool } from '../tools/read-ranges.js';
import { runChecksTool } from '../tools/run-checks.js';
import { TurnlessMcpServer } from './server.js';

export interface CreateServerOptions {
  snapshotInstructions?: boolean;
}

/**
 * Create a TurnlessMcpServer pre-registered with the 5 batch_* tools.
 */
export function createTurnlessServer(
  defaultCwd = process.cwd(),
  opts: CreateServerOptions = {},
): TurnlessMcpServer {
  const server = new TurnlessMcpServer(defaultCwd, {
    instructionsProvider: opts.snapshotInstructions
      ? () => buildWorkspaceSnapshot(defaultCwd)
      : undefined,
  });
  server.registerTool(batchSearchTool);
  server.registerTool(outlineTool);
  server.registerTool(readRangesTool);
  server.registerTool(applyEditsTool);
  server.registerTool(runChecksTool);
  return server;
}
