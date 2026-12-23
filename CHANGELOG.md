# Changelog

All notable changes to `turnless` will be documented in this file.

## [0.3.0] - 2026-12-23

### Added
- **`batch_search` symbol locations:** New `outputMode: "symbols"` for `text` and `regex` queries returns grouped `path:start-end` addresses of the enclosing named definitions, without code. `content` mode may add up to 1,500 characters of these addresses after the original results. Each address can be passed to `batch_read.specs` as is. Lines that cannot be placed with confidence are marked `[unclassified]`.

### Fixed
- **TS/JS outline:** A token-based parser replaces the line-by-line one, so function ranges no longer run into the next definition. This corrects `batch_outline`, `batch_read` by name and the new symbol locations around generics, JSX, ternaries, destructuring defaults, `static {}` blocks and callbacks. Definitions that cannot be read on their own by line range are reported as ambiguous.

### Known limits
- Names exported through destructuring (`export const { a, b } = ...`) are not listed.
- A JSX tag written with a space after `<`, U+2028 as a line end, identifiers written with unicode escapes, about 65 stacked type operators, and a regex or JSX that starts a line right after a statement without a semicolon can be misread.

## [0.2.4] - 2026-12-17

### Security
- **`batch_search` git:** Blocked `git grep -O` / `--open-files-in-pager`, which ran an arbitrary program from a "read-only" query, and any abbreviation of a dangerous long flag (git accepts unique prefixes such as `--open-files-in-p` or `--outp`). `remote -v` output now masks credentials embedded in URLs. Every letter of a single-dash flag is checked, so bundles with digits or attached values (`-nO<cmd>`, `-1O<cmd>`) are refused; an attached value such as `-Sfoo` is now refused too (pass `-S foo`). `status -v`, `describe --dirty/--broken` and `blame --contents/--ignore-revs-file/-S` (reads outside the repository) are refused, including abbreviated forms. Git queries run with `--no-optional-locks` and `GIT_NO_LAZY_FETCH=1`, pin `core.hooksPath`, `core.fsmonitor`, `log.showSignature` and the `gpg.*` programs, blank every configured `filter.<name>` driver, and pass `--no-ext-diff`/`--no-textconv` (also to `stash list|show`), so a repository's own `.git/config` cannot make a read-only query run a program.
- **`batch_search` git (review follow-up):** Refused flags are matched down to a one-letter unique prefix (`describe --b`, `status --v`), with exact options that share a prefix still allowed (`blame --ignore-rev`, `ls-files --exclude`). `branch`/`tag` arguments are parsed the way git parses them, so a listing flag swallowed as the value of `--format`, `--sort` or `--contains` no longer lets a name through to create a branch or tag. `ls-files --exclude-from`/`--exclude-per-directory`/`-X` and `grep --file` (read a file from any path) are refused. A git query is refused when the repo filter-driver config cannot be read in full (timeout, error, or over the output cap) instead of running with some drivers still enabled; a `git` that fails to start is no longer mistaken for "no filters configured".

### Fixed
- **`batch_search` (rg):** Backslashes in matched code are kept; only file paths are normalized to `/` (via `rg --path-separator /`). Content lines read the same with or without rg installed (`path:12: text`, context `path-11- text`); rg output is parsed with `--null`, so a `:` or `-` in a file name cannot shift the line number.
- **`batch_check` / `batch_edit` verify:** Logs over 128 KiB keep their head and tail instead of only the head, so a final error line still shows, with an `[output truncated: … bytes total …]` notice. Very long single lines are clipped in the middle so they cannot push the error out of the budget. `rg`/`git` output keeps head-only capping so parsed lines are never split at a seam.
- **`batch_read`:** A `path` with no ranges or symbols reads the whole file; over budget it returns the head plus the exact `specs` range to read next (no more "must provide ranges and/or symbols" error).
- **`batch_search` git:** Accepts a leading `git` (`git status --short`), allows `rev-list` and `remote` / `remote -v`, and takes a per-query `timeoutSec` (default raised from 10 s to 30 s, max 120 s). Write commands stay blocked.
- **`batch_edit`:** Every response starts with `Status: write=…; verify=…; rollback=…`; the description now says rollback covers failed disk writes only and a failed `verify` keeps the edits. The verify result is kept whole when a large diff preview must be cut.
- **Output budget:** Truncated responses now fit inside `maxChars` including the footer.
- **Commands that cannot start:** A synchronous `spawn()` failure is reported as a failed run, so `batch_edit` still answers with `write=applied; verify=fail` after writing files, and `batch_check` reports the failure instead of a bare tool error. Uncut output is decoded in one piece, so a multi-byte character at the 64 KiB mark is no longer garbled.
- **Budgets (review follow-up):** `batch_check` full mode cuts each entry from its middle, keeping every command's last lines, and line clipping stays within its limit however small. Every `batch_edit` response, rejections included, fits the caller's `maxChars`, and successful ones stay under the 64 KiB byte cap. `batch_read` never drops a block silently: over budget it cuts the first block that does not fit at a line boundary and ends with one `[output budget used; read next with specs: [...]]` line naming where to resume and every block not shown, or counting those that do not fit in the list. That line is the only read-next list in a response (a whole-file read is cut the same way as a range) and holds at most 40 specs, so it can be passed back to `batch_read` as is; when nothing fits at the budget the block is counted under "raise maxChars" instead of being handed back unchanged; a single line too long for the budget is clipped by characters and bytes and never listed again, so following the read-next specs always ends. That line replaces the generic `[truncated: …]` footer for `batch_read`, and the whole response stays within both `maxChars` and the 64 KiB UTF-8 byte cap. The snapshot tip still wins over a `maxChars` smaller than title + tip.
- **`batch_outline`:** A missing file sets `isError`; files without a parser report `unsupported file type` instead of `no symbols found`.

### Changed
- **Claude:** `batch_read` now carries `anthropic/alwaysLoad` alongside `batch_search` (edit and check stay deferred). Server instructions and routing rules name all 5 tools and show the "several sections of the same file → one `specs` entry" pattern; the workspace snapshot puts the tool tip first and never cuts it. `doctor --host claude` names expected vs actual `alwaysLoad` tools on mismatch.
- **`batch_search` schema:** The top-level single-query shorthand lists only `type`, `pattern`, and `path` (other fields are still accepted) to keep Claude `tools/list` under 8,000 bytes.
- **CI:** Installs ripgrep so the rg output test runs on every OS.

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
