import { buildWorkspaceSnapshot } from '../snapshot/snapshot.js';
import { applyEditsTool } from '../tools/apply-edits.js';
import { batchSearchTool } from '../tools/batch-search.js';
import { outlineTool } from '../tools/outline.js';
import { readRangesTool } from '../tools/read-ranges.js';
import { runChecksTool } from '../tools/run-checks.js';
import type { McpToolDefinition } from './server.js';
import { TurnlessMcpServer } from './server.js';

export interface CreateServerOptions {
  snapshotInstructions?: boolean;
  multiWorkspace?: boolean;
}

const MULTI_WORKSPACE_CWD_DESCRIPTION =
  'Required absolute path of the active workspace directory (e.g. "D:/projects/my-app")';

function withMultiWorkspaceCwdSchema(tool: McpToolDefinition): McpToolDefinition {
  const schema = tool.inputSchema;
  const rawProps = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  const existingCwdProp = rawProps.cwd ?? { type: 'string' };
  const existingRequired = Array.isArray(schema.required) ? (schema.required as string[]) : [];
  const nextRequired = existingRequired.includes('cwd') ? existingRequired : ['cwd', ...existingRequired];

  return {
    ...tool,
    inputSchema: {
      ...schema,
      properties: {
        ...rawProps,
        cwd: {
          ...existingCwdProp,
          type: 'string',
          description: MULTI_WORKSPACE_CWD_DESCRIPTION,
        },
      },
      required: nextRequired,
    },
  };
}

/**
 * Create a TurnlessMcpServer pre-registered with the 5 batch_* tools.
 */
export function createTurnlessServer(
  defaultCwd = process.cwd(),
  opts: CreateServerOptions = {},
): TurnlessMcpServer {
  const multiWorkspace = Boolean(opts.multiWorkspace);
  const server = new TurnlessMcpServer(defaultCwd, {
    multiWorkspace,
    instructionsProvider: opts.snapshotInstructions
      ? () => buildWorkspaceSnapshot(defaultCwd)
      : undefined,
  });
  const baseTools = [
    batchSearchTool,
    outlineTool,
    readRangesTool,
    applyEditsTool,
    runChecksTool,
  ];
  for (const tool of baseTools) {
    server.registerTool(multiWorkspace ? withMultiWorkspaceCwdSchema(tool) : tool);
  }
  return server;
}
