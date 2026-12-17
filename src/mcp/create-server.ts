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
  claudeMode?: boolean;
}

export const CLAUDE_ROUTING_INSTRUCTIONS_PREFIX =
  'For 2+ independent searches, use one `batch_search` call with `queries[]` instead of separate Grep, Glob, or shell searches.';

export const CLAUDE_ROUTING_INSTRUCTIONS =
  `${CLAUDE_ROUTING_INSTRUCTIONS_PREFIX} Each query defaults to exact text with \`outputMode: "content"\` (\`file:line\` snippets) and accepts \`path\` and \`maxResults\`.`
  + ' 2+ files or sections of the same file: one `batch_read`, `specs: ["a.ts:1-40,90-120"]`.'
  + ' Deferred: `batch_outline`, `batch_edit`, `batch_check`.';

function buildInstructionsProvider(
  defaultCwd: string,
  opts: CreateServerOptions,
): (() => string | undefined) | undefined {
  const claudeMode = Boolean(opts.claudeMode);
  const snapshotInstructions = Boolean(opts.snapshotInstructions);
  if (claudeMode && snapshotInstructions) {
    return () => `${CLAUDE_ROUTING_INSTRUCTIONS}\n\n${buildWorkspaceSnapshot(defaultCwd)}`;
  }
  if (claudeMode) {
    return () => CLAUDE_ROUTING_INSTRUCTIONS;
  }
  if (snapshotInstructions) {
    return () => buildWorkspaceSnapshot(defaultCwd);
  }
  return undefined;
}

// Claude Code defers MCP tool schemas behind ToolSearch, and models rarely load them: in real transcripts the
// deferred tools were almost never called. Searching and reading are the highest-volume native bursts, so those
// two schemas are always loaded; edit and check stay deferred to keep the per-session schema cost small.
export const CLAUDE_ALWAYS_LOAD_TOOLS: readonly string[] = ['batch_search', 'batch_read'];

function withClaudeAlwaysLoad(tool: McpToolDefinition): McpToolDefinition {
  if (!CLAUDE_ALWAYS_LOAD_TOOLS.includes(tool.name)) return tool;
  return {
    ...tool,
    _meta: {
      ...tool._meta,
      'anthropic/alwaysLoad': true,
    },
  };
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
  const claudeMode = Boolean(opts.claudeMode);
  const server = new TurnlessMcpServer(defaultCwd, {
    multiWorkspace,
    instructionsProvider: buildInstructionsProvider(defaultCwd, opts),
  });
  const baseTools = [
    batchSearchTool,
    outlineTool,
    readRangesTool,
    applyEditsTool,
    runChecksTool,
  ];
  for (const baseTool of baseTools) {
    const workspaceTool = multiWorkspace ? withMultiWorkspaceCwdSchema(baseTool) : baseTool;
    server.registerTool(claudeMode ? withClaudeAlwaysLoad(workspaceTool) : workspaceTool);
  }
  return server;
}
