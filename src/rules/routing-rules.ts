import type { CanonicalHost } from '../adapters/shared.js';

export type RoutingHost = CanonicalHost;

const ROUTING_BODY = `# turnless MCP Tool Routing

Use \`turnless\` MCP tools to cut tool turns and token overhead while keeping outputs bounded:

- **\`batch_search\`**: Whenever you need >=2 text/regex searches, file globs, fuzzy path lookups (\`type: "fuzzy"\`), or read-only \`git\` queries (\`status\`, \`diff\`, \`log\`, \`show\`, \`rev-list\`, \`remote -v\`; a leading \`git\` is optional), combine them into a single \`batch_search\` call instead of serial searches. Start broad with \`outputMode: "files_with_matches"\` or \`"count"\`. For text/regex, \`content\` may suggest enclosing named functions or methods; use \`outputMode: "symbols"\` for grouped locations without code. Unclassified locations cannot be assigned confidently, and incomplete results may omit matches.
- **Search to read**: Copy each complete \`path:start-end\` address into one \`batch_read.specs\` call using the same \`cwd\`. Search again after editing the file. Duplicate names can be ambiguous; prefer addresses or resolve ambiguity before reading by name.
- **\`batch_outline\`**: Inspect symbols, headings, and 1-based \`[start-end]\` line ranges on unfamiliar or large files (>200 lines) across 1..40 files before reading code.
- **\`batch_read\`**: Fetch targeted line ranges (\`files\` / \`specs\`) or named symbols (\`symbols: ["foo", "Class.method"]\`) across multiple files in one call instead of reading entire files sequentially. \`{ path }\` alone reads a whole file (head + next range when over budget).
- **Several sections of the same file**: one \`batch_read\` call with every range in one spec, e.g. \`specs: ["src/a.ts:1-40,120-160,300-320"]\`, instead of repeated reads with offsets.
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

// OMP mounts MCP tools as shell commands (`mcp__turnless_<tool>`) and its mount notice says to run `--help`
// first. Transcripts showed one wasted `--help` call per tool and ~1 in 6 calls failing on under-escaped
// regex backslashes inside `-j` JSON or on schema limits, so the call syntax is spelled out here.
const OMP_NOTE = [
  '> **OMP tool-command syntax:** turnless tools are shell commands named `mcp__turnless_<tool>` (e.g. `mcp__turnless_batch_search`). The Quick Schemas below are the full argument shape: call the tool directly, do not run `--help` first.',
  '> - Pass arguments as one JSON object: `mcp__turnless_batch_search -j \'{"queries":[{"pattern":"foo","path":"src"},{"type":"git","pattern":"status --short"}]}\'`',
  '> - JSON needs every regex backslash doubled: `"pattern":"createVerdict\\\\("`. A lone `\\(` is invalid JSON and the call fails before it runs. Single quotes pass the text through unchanged.',
  '> - When the JSON itself contains a single quote, feed it on stdin instead of `-j`:',
  ">   `mcp__turnless_batch_search - <<'JSON'` / `{\"queries\":[{\"type\":\"regex\",\"pattern\":\"it\\\\('\",\"path\":\"tests\"}]}` / `JSON` (one item per line).",
  '> - `maxResults` above 200 per query is rejected before the call runs; `maxChars` is clamped to 200..32000.',
  '',
  '',
].join('\n');

/**
 * Render host-specific MCP tool routing rules.
 */
export function renderRoutingRules(host: RoutingHost): string {
  switch (host) {
    case 'cursor':
      return `${FRONTMATTER}${ROUTING_BODY}`;
    case 'omp':
      return `${FRONTMATTER}${OMP_NOTE}${ROUTING_BODY}`;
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
