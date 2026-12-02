import { TurnlessMcpServer } from './mcp/server.js';
import { applyEditsTool } from './tools/apply-edits.js';
import { batchSearchTool } from './tools/batch-search.js';
import { outlineTool } from './tools/outline.js';
import { readRangesTool } from './tools/read-ranges.js';
import { runChecksTool } from './tools/run-checks.js';

export function createTurnlessServer(defaultCwd = process.cwd()): TurnlessMcpServer {
  const server = new TurnlessMcpServer(defaultCwd);
  server.registerTool(batchSearchTool);
  server.registerTool(outlineTool);
  server.registerTool(readRangesTool);
  server.registerTool(applyEditsTool);
  server.registerTool(runChecksTool);
  return server;
}

const isEntrypoint = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop() ?? '');
if (isEntrypoint || process.argv.includes('--stdio')) {
  createTurnlessServer(process.cwd()).startStdio();
}
