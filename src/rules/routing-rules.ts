import type { CanonicalHost } from '../adapters/shared.js';

export type RoutingHost = CanonicalHost;

const ROUTING_BODY = `# turnless MCP Tool Routing

Use \`turnless\` MCP tools to cut tool turns and token overhead while keeping outputs bounded:

- **\`batch_search\`**: Whenever you need >=2 text/regex searches, file globs, fuzzy path lookups (\`type: "fuzzy"\`), or read-only \`git\` queries (\`status\`, \`diff\`, \`log\`, \`show\`), combine them into a single \`batch_search\` call instead of serial searches. Start broad with \`outputMode: "files_with_matches"\` or \`"count"\`.
- **\`batch_outline\`**: Inspect symbols, headings, and 1-based \`[start-end]\` line ranges on unfamiliar or large files (>200 lines) across 1..40 files before reading code.
- **\`batch_read\`**: Fetch targeted line ranges (\`files\` / \`specs\`) or named symbols (\`symbols: ["foo", "Class.method"]\`) across multiple files in one call instead of reading entire files sequentially.
- **\`batch_edit\`**: Apply multi-hunk or multi-file edits atomically in one call; pass \`verify\` to run a fast check right after writing.
- **\`batch_check\`**: Run >=2 independent verification commands (typecheck, lint, tests) concurrently with compact output instead of serial shell calls.
- **Size caps**: Respect \`maxChars\` / \`maxResults\` defaults. When output is truncated, narrow the query, path, or line range rather than dumping whole files.
- **Paths**: Prefer workspace-relative paths (e.g. \`src/a.ts\`); absolute paths outside the active workspace/worktree are blocked.

## Quick Schemas

- \`batch_search\`: \`{ queries: [{ type?: "text"|"regex"|"glob"|"fuzzy"|"git", pattern, path?, glob?, caseSensitive?, outputMode?, maxResults? }], cwd?, maxChars? }\` (or top-level \`{ pattern, type? }\`)
- \`batch_outline\`: \`{ paths: ["src/a.ts", ...], cwd?, maxChars? }\` (or \`{ path: "src/a.ts" }\`)
- \`batch_read\`: \`{ files: [{ path, ranges?: [[start, end]], symbols?: ["fn", "Cls.m"] }] }\` or \`{ specs: ["src/a.ts:1-20,50-80"] }\` (or \`{ path, symbols|ranges|startLine, endLine }\`)
- \`batch_edit\`: \`{ edits: [{ path, hunks?: [{ target, replacement, startLine?, endLine?, replaceAll? }], create?, overwrite? }], dryRun?, verify? }\`
- \`batch_check\`: \`{ commands: [{ name?, command, cwd?, timeoutSec? } | "npm test"], concurrency?, timeoutSec?, outputMode? }\`
`;

const FRONTMATTER = [
  '---',
  'description: "turnless MCP tool routing rules"',
  'alwaysApply: true',
  '---',
  '',
].join('\n');

const CLAUDE_HEADER = '<!-- managed-by: turnless -->\n\n';

// Antigravity namespaces plugin MCP tools as mcp_<plugin>_<server>_<tool> (hence mcp_turnless_turnless_*).
const ANTIGRAVITY_NOTE = `> **Antigravity multi-workspace mode:** Always pass \`cwd\` set to the active workspace root directory (\`Command Working Directory\` / \`Active Workspaces\`). Prefer eager \`mcp_turnless_turnless_batch_search\`, \`mcp_turnless_turnless_batch_outline\`, \`mcp_turnless_turnless_batch_read\`, \`mcp_turnless_turnless_batch_edit\`, and \`mcp_turnless_turnless_batch_check\` over \`run_command\` (\`Select-String\`, \`Get-ChildItem\`, \`git status|diff|log\`) and sequential \`read_file\` calls — including during read-only planning.

`;

/**
 * Render host-specific MCP tool routing rules.
 */
export function renderRoutingRules(host: RoutingHost): string {
  switch (host) {
    case 'cursor':
    case 'omp':
      return `${FRONTMATTER}${ROUTING_BODY}`;
    case 'claude':
      return `${CLAUDE_HEADER}${ROUTING_BODY}`;
    case 'antigravity':
      return `${ANTIGRAVITY_NOTE}${ROUTING_BODY}`;
    case 'codex':
    case 'deepseek':
    case 'gemini':
    case 'opencode':
      return ROUTING_BODY;
    default: {
      const exhaustive: never = host;
      throw new Error(`Unsupported routing rules host: ${String(exhaustive)}`);
    }
  }
}
