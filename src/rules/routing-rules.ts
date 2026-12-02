export type RoutingHost = 'claude' | 'cursor' | 'omp';

const ROUTING_BODY = `# turnless MCP Tool Routing

Use \`turnless\` MCP tools to cut tool turns and token overhead while keeping outputs bounded:

- **\`batch_search\`**: Whenever you need >=2 text/regex searches, file globs, or read-only \`git\` queries (\`status\`, \`diff\`, \`log\`, \`show\`), combine them into a single \`batch_search\` call instead of serial searches. Start broad with \`outputMode: "files_with_matches"\` or \`"count"\`.
- **\`outline\`**: Inspect symbols, headings, and line ranges on unfamiliar or large files (>200 lines) before reading code.
- **\`read_ranges\`**: Fetch targeted line ranges across multiple files or slices in one call instead of reading entire files sequentially.
- **\`apply_edits\`**: Apply multi-hunk or multi-file edits atomically in one call; pass \`verify\` to run a fast check right after writing.
- **\`run_checks\`**: Run >=2 independent verification commands (typecheck, lint, tests) concurrently with compact output instead of serial shell calls.
- **Size caps**: Respect \`maxChars\` / \`maxResults\` defaults. When output is truncated, narrow the query, path, or line range rather than dumping whole files.

## Quick Schemas

- \`batch_search\`: \`{ queries: [{ type?: "text"|"regex"|"glob"|"git", pattern, path?, glob?, outputMode?, maxResults? }], cwd?, maxChars? }\` (or top-level \`{ pattern, type? }\`)
- \`outline\`: \`{ paths: ["src/a.ts", ...], cwd?, maxChars? }\` (or \`{ path: "src/a.ts" }\`)
- \`read_ranges\`: \`{ files: [{ path, ranges: [[start, end]] }] }\` or \`{ specs: ["src/a.ts:1-20,50-80"] }\` (or \`{ path, startLine, endLine }\`)
- \`apply_edits\`: \`{ edits: [{ path, hunks?: [{ target, replacement, startLine?, endLine?, replaceAll? }], create?, overwrite? }], dryRun?, verify? }\`
- \`run_checks\`: \`{ commands: [{ name?, command, cwd?, timeoutSec? } | "npm test"], concurrency?, timeoutSec?, outputMode? }\`
`;

const FRONTMATTER = [
  '---',
  'description: "turnless MCP tool routing rules"',
  'alwaysApply: true',
  '---',
  '',
].join('\n');

const CLAUDE_HEADER = '<!-- managed-by: turnless -->\n\n';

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
    default: {
      const exhaustive: never = host;
      throw new Error(`Unsupported routing rules host: ${String(exhaustive)}`);
    }
  }
}
