# Changelog

All notable changes to `turnless` will be documented in this file.

## [0.2.3] - 2026-12-04

### Fixed
- **`resolveSafePath`:** Separated lexical workspace-boundary escapes (relative traversal and external absolute paths) from true symlink/junction escapes while preserving 100% containment and symlinked `cwd` aliases; error messages now include `cwdReal` and relative-path guidance without mislabeling external absolute paths as `symlink/junction`.

### Added
- **Worktree & relative-path guidance:** `buildWorkspaceSnapshot` now emits `Root: <resolvedCwd> (git worktree — use relative paths)` only when `.git` is a file (0 extra bytes for normal repositories); added concise `Relative path` hints to `batch_search`, `batch_outline`, `batch_read`, and `batch_edit` schemas (keeping Claude `tools/list` `< 8,000` bytes) and a `Paths` bullet to routing rules.
- **Benchmarks:** Improved `offline-analyze` classification for directory-prefixed shell/PowerShell commands and added `--claude` dual-server A/B, repeat dispersion, and stream-json tool metrics to `live-ab`.

## [0.2.2] - 2026-12-03

### Added
- **`claude`:** Wired `--claude` (`claudeMode`) across `claude-plugin/.mcp.json`, installer-generated `plugin/.mcp.json`, and installer-merged `~/.claude.json` / `.mcp.json` (preserving user-configured opt-out fields on `mcpServers.turnless`); emitted concise `batch_search` routing instructions in `initialize.result.instructions` and per-tool `_meta: { "anthropic/alwaysLoad": true }` on `batch_search` (`7,648` bytes total `tools/list` schema), and upgraded `turnless doctor --host claude` to verify both on the wire.

## [0.2.1] - 2026-12-03

### Fixed & Added
- **`antigravity` (`agy`):** Marked all 5 `batch_*` tools `"eager": true` in `mcp_config.json`, wired user-scope plugin installations to run `server.mjs --multi-workspace` (and project-scope with `--cwd <dir>`), added Antigravity `doctor` checks for eager tools and scope args, and prepended multi-workspace `cwd` routing guidance to `rules/AGENTS.md`.
- **MCP multi-workspace mode & tool annotations:** Added opt-in `--multi-workspace` flag to `turnless serve`, `turnless mcp`, and `server-entry.ts` (making `cwd` required in `tools/list`, validating absolute non-root/non-system workspace roots, and supporting `.git` root inference from absolute file paths), plus MCP `annotations` (`readOnlyHint`, `destructiveHint`, `openWorldHint`) on all 5 tools.

## [0.2.0] - 2026-12-02

### Breaking Changes
- Renamed the 5 MCP tools to a uniform `batch_*` family (`tools/list` exposes exactly these 5 tools with zero legacy duplicates):
  - `batch_search` (unchanged)
  - `outline` → `batch_outline`
  - `read_ranges` → `batch_read`
  - `apply_edits` → `batch_edit`
  - `run_checks` → `batch_check`

### Added
- **5 new capability-aware host adapters** (both `--scope user` and `--scope project`):
  - `antigravity` (alias `agy`): self-contained native plugin (`plugin.json`, `mcp_config.json`, `hooks.json` `SessionStart` → `injectSteps`, `rules/AGENTS.md`).
  - `codex`: comment-preserving `[mcp_servers.turnless]` in `config.toml`, `SessionStart` hook in `hooks.json`, managed block in `AGENTS.md`.
  - `deepseek` (alias `dsh`): Cordis patch entry in `cordis.patch.yml` (`@deepseek-ai/dsh-mcp-client` with `--snapshot-instructions` feeding `initialize.instructions` into `ctx.systemPrompt`) and managed block in `AGENTS.md`.
  - `gemini`: `mcpServers.turnless` + `hooks.SessionStart` in `settings.json`, managed block in `GEMINI.md`.
  - `opencode`: `mcp.servers.turnless` in `opencode.json`, `experimental.chat.system.transform` snapshot plugin, managed block in `AGENTS.md`.
- **MCP read/search & server upgrades:**
  - `batch_read`: `symbols` lookup sharing the `batch_outline` parser (single read per file, explicit ambiguity reporting, closest-name suggestions when not found).
  - `batch_search`: `type: "fuzzy"` path-only matching with basename & word-boundary priority and capped output.
  - `turnless serve` / `turnless mcp`: opt-in `--snapshot-instructions` flag delivering the workspace snapshot via MCP `initialize.instructions` for hookless hosts.
- **Shared adapter utilities & zero-dependency formatters:** `shared.ts`, `managed-block.ts`, `toml-section.ts`, `cordis-patch.ts`.
- **Benchmarks:** Extended `benchmark/offline-analyze.ts` with Codex and Antigravity JSONL transcript parsers and added `--host <claude|codex>` support to `benchmark/live-ab.ts`.

### Fixed
- `batch_outline`: fixed `findBraceBlockEnd` so `{}` inside parameter defaults (`= {}`), destructuring, pre-parameter generics, and inline union return types (`): { ok: true } | { ok: false } {`) no longer terminate function spans early; improved multi-line TypeScript function/method signature matching.
- `batch_search`: fixed `glob` queries to honor `caseSensitive: false`.

## [0.1.0] - 2026-12-02
- Initial release with 5 MCP tools, workspace snapshot hooks/extensions, Claude Code / Cursor / OMP adapters, and offline + live A/B benchmark suite.
