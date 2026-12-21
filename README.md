# turnless

**Fewer turns, fewer tokens across 8 AI coding harnesses.**

[Tiếng Việt (README.vi.md)](README.vi.md) · [Changelog](CHANGELOG.md) · [Security Policy](SECURITY.md) · [Contributing](CONTRIBUTING.md)

`turnless` is a **zero-runtime-dependency** TypeScript MCP toolkit that bundles five size-capped, workspace-contained batch tools (`batch_search`, `batch_outline`, `batch_read`, `batch_edit`, `batch_check` — **7,610 bytes** combined `tools/list` schema), session-start workspace snapshots, and host-specific tool-routing rules for **Claude Code**, **Cursor**, **OMP (Oh My Pi)**, **Antigravity (`agy`)**, **Codex CLI**, **DeepSeek Harness (`dsh`)**, **Gemini CLI**, and **OpenCode**.

---

## Why `turnless` (and what to realistically expect)

Different coding harnesses have different bottlenecks:

- **Claude Code & Cursor** already issue parallel tool calls inside a single turn and do not run a per-call cloud safety review. Their wins come from **collapsing multi-step research/triage bursts**, **reading named symbols or targeted slices in one call**, **combining multi-file edits with inline `verify`**, **preventing context blowups via strict output caps** (default `8,000` chars / `65,536` bytes), and **skipping cold-start orientation turns** via the session-start snapshot.
- **OMP (Oh My Pi)** and **Antigravity** exhibit much higher sequential read/search bursts in real transcripts, where batching searches, outlines, reads, and checks cuts total tool calls substantially.

Every number below is measured directly on this repo's benchmark suite — no synthetic "X% faster" promises.

---

## Turnless in Action

**One MCP call, three queries.** This `batch_search` run finds text, matches test files by glob, and lists tracked files with read-only Git in the same call.

![Batch search returns three result sets from one call: a symbol match, matching test files, and Git-tracked tool files](assets/demo/batch-search.png)

**Workspace snapshot.** This excerpt shows the stack, npm scripts, and repository layout that a session can start with.

![Turnless workspace snapshot for this repository, showing TypeScript, npm scripts, and the source and test directories](assets/demo/workspace-snapshot.png)

---

## Quickstart

Requires **Node.js >= 20**.

```bash
# Install for your host (user scope by default)
npx turnless install --host claude
npx turnless install --host cursor
npx turnless install --host omp
npx turnless install --host antigravity   # alias: agy
npx turnless install --host codex
npx turnless install --host deepseek      # alias: dsh
npx turnless install --host gemini
npx turnless install --host opencode

# Verify MCP stdio server, 5 tools, rules, and session-start snapshot
npx turnless doctor --host codex

# Cleanly remove only turnless entries (preserves your existing configs, hooks, and comments)
npx turnless uninstall --host codex
```

### Options

- `--host <claude|cursor|omp|antigravity|codex|deepseek|gemini|opencode>` — target host (`agy` -> `antigravity`, `dsh` -> `deepseek`)
- `--scope <user|project>` — install into user home or current project directory
- `--dry-run` — preview planned changes without writing files
- `--json` — machine-readable `install` / `doctor` output
- `turnless serve [--cwd <dir>] [--snapshot-instructions] [--multi-workspace] [--claude]` — start the MCP JSON-RPC 2.0 stdio server directly (optionally exposing workspace snapshot on `initialize.instructions` or enabling multi-workspace `cwd` containment)
- `turnless snapshot [--cwd <dir>]` — print the read-only workspace snapshot

### Claude Code Plugin Mode

You can also load the bundled plugin directly without modifying `~/.claude.json`:

```bash
claude --plugin-dir ./claude-plugin
```

---

## What `install` Configures per Host

All edits to existing JSON, TOML, Cordis YAML, and shared Markdown (`AGENTS.md` / `GEMINI.md`) files create a one-time `.bak-turnless` backup, write atomically, and preserve existing user entries and comments. Shared Markdown files use managed marker blocks (`<!-- turnless:start -->...<!-- turnless:end -->`) so `uninstall` removes only turnless content.

| Host | Alias | MCP Registration (`user` / `project`) | Session-Start Snapshot | Routing Rules |
| :--- | :--- | :--- | :--- | :--- |
| **Claude Code** | — | `~/.claude.json` / `.mcp.json` (`mcpServers.turnless`) | `~/.claude/settings.json` / `.claude/settings.json` (`SessionStart` hook) | `rules/turnless.md` |
| **Cursor** | — | `~/.cursor/mcp.json` / `.cursor/mcp.json` | `hooks.json` (`sessionStart` hook) | `rules/turnless.mdc` (`alwaysApply: true`) |
| **OMP** | — | `~/.omp/agent/mcp.json` / `.omp/mcp.json` | `extensions/turnless-snapshot.js` (`before_agent_start`) | `rules/turnless.md` (`alwaysApply: true`) |
| **Antigravity** | `agy` | Native plugin `~/.gemini/config/plugins/turnless/` / `.agents/plugins/turnless/` (`mcp_config.json`) | Native plugin `hooks.json` (`SessionStart` -> `injectSteps`) | Native plugin `rules/AGENTS.md` |
| **Codex CLI** | — | `~/.codex/config.toml` / `.codex/config.toml` (`[mcp_servers.turnless]`) | `hooks.json` (`SessionStart` stdout; approve via `/hooks` in Codex TUI if prompted) | Managed block in `~/.codex/AGENTS.md` / `./AGENTS.md` |
| **DeepSeek Harness** | `dsh` | `$DSH_HOME/cordis.patch.yml` / `.dsh/cordis.patch.yml` (`@deepseek-ai/dsh-mcp-client`; project scope uses `--patch .dsh/cordis.patch.yml`) | Native via MCP `initialize.instructions` (`--snapshot-instructions` -> `ctx.systemPrompt` `mcp:turnless`) | Managed block in `$DSH_HOME/AGENTS.md` / `./AGENTS.md` |
| **Gemini CLI** | — | `~/.gemini/settings.json` / `.gemini/settings.json` (`mcpServers.turnless`) | `settings.json` (`hooks.SessionStart` -> `additionalContext`) | Managed block in `~/.gemini/GEMINI.md` / `./GEMINI.md` |
| **OpenCode** | — | `~/.config/opencode/opencode.json` / `./opencode.json` (`mcp.servers.turnless`, `type: "local"`) | `plugins/turnless-snapshot.js` (`experimental.chat.system.transform`) | Managed block in `~/.config/opencode/AGENTS.md` / `./AGENTS.md` |

---

## The 5 MCP Tools

Every tool enforces workspace `cwd` containment (`resolveSafePath`) and output budgeting (`capOutput`, default `8,000` chars, max `32,000` chars).

| Tool | Purpose | Key Inputs |
| :--- | :--- | :--- |
| `batch_search` | Run 1–20 `text`, `regex`, `glob` (with `caseSensitive`), `fuzzy` (path-only), or read-only `git` queries (leading `git` optional, per-query `timeoutSec`, default 30 s) in one call; find enclosing definitions with `content` suggestions or `symbols` output | `queries`, `cwd`, `maxChars` |
| `batch_outline` | Extract 1-based `[startLine, endLine]` symbol ranges across 1–40 files (TS/JS, Python, Go, Rust, Java/C#/PHP, MD, JSON, YAML, CSS, HTML) | `paths`, `cwd`, `maxChars` |
| `batch_read` | Read targeted line ranges (`files`/`specs`) and/or named `symbols` (`"fn"`, `"Class.method"`) in one read per file with ambiguity & closest-name reporting; a bare `path` reads the whole file (head + next range when over budget) | `files` / `specs`, `path`, `symbols`, `cwd`, `maxChars` |
| `batch_edit` | Atomic multi-file hunks/creates (`dryRun`, CRLF/LF preservation, full rollback on write error) + optional inline `verify` command (a failed verify keeps the edits; first output line reports write/verify/rollback) | `edits`, `dryRun`, `verify`, `verifyTimeoutSec`, `maxChars` |
| `batch_check` | Run 1–12 non-interactive commands concurrently (`concurrency` 1–8) with `compact` error-focused or `full` output | `commands`, `concurrency`, `timeoutSec`, `outputMode`, `maxChars` |

---

### From search results to definitions

For `text` and `regex` searches, `content` keeps the matching lines and may suggest enclosing named functions or methods when space permits. Set `outputMode: "symbols"` to return grouped locations instead of code. Locations that cannot be assigned confidently remain unclassified; an incomplete result is not proof that no other matches exist.

Copy each complete `path:start-end` address into `batch_read.specs` to read the definitions in one call, using the same `cwd` as the search. Addresses refer to the file as it was searched; search again after editing it. Duplicate names do not identify a unique definition: use the returned address, or resolve ambiguity before reading by name.

For example, if `src/example.ts` contains the following three lines:

```typescript
export function greet() {
  return "hello";
}
```

Call `batch_search` with:

```json
{"queries":[{"type":"text","pattern":"hello","path":"src/example.ts","outputMode":"symbols"}]}
```

Its location includes `src/example.ts:1-3`. Copy that address into a `batch_read` call:

```json
{"specs":["src/example.ts:1-3"]}
```

Use the addresses returned by your own search, rather than these example line numbers.

---

## Security Model

Because MCP shell tools sit outside host-level Bash permission hooks, `turnless` enforces fail-closed local guards ([SECURITY.md](SECURITY.md)):

- **Path & symlink containment:** `resolveSafePath` resolves `realpath` up to the deepest existing ancestor, rejecting `..` traversal, external absolute/UNC paths, null bytes, and symlinks/junctions pointing outside `cwd`.
- **Default command deny list:** `batch_check` and `batch_edit.verify` reject destructive filesystem deletes (`rm -rf`, `del /s`, `rd /s`, `Remove-Item -Recurse -Force`), disk formatting (`mkfs`, `dd of=/dev/`), privilege escalation (`sudo`, `su`, `doas`, `runas`), `chmod 777`, `taskkill /f` / `shutdown`, outward or destructive git (`git push`, `git reset --hard`, `git clean -f`, `git branch -D`), `npm publish`, `curl | sh`, `iwr | iex`, `eval`/`Invoke-Expression`, destructive SQL (`DROP DATABASE`, `DROP TABLE`, `TRUNCATE TABLE`), and fork bombs. Extend via `TURNLESS_EXTRA_DENY`.
- **Read-only git allowlist:** `batch_search(type: "git")` rejects shell metacharacters and restricts `execArgs('git', ..., { shell: false })` to safe read-only subcommands and flags.
- **Snapshot privacy:** `buildWorkspaceSnapshot` ignores `.env*` files.

---

## Benchmarks

### 1. Offline Transcript Replay (858 Real Local Sessions)

Measured via `benchmark/offline-analyze.ts` over real local Claude Code, OMP, Codex CLI, and Antigravity `.jsonl` transcripts (`benchmark/results/offline-summary.json`, sanitized, zero paths/prompts):

| Host | Sessions | Total Tool Calls | Projected Turnless Calls | Calls Saved | Est. Turns Saved | Oversized Outputs (>8k chars) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| **Claude Code** | 651 | 76,048 | 72,905 | 3,143 (**4.1%**) | 1,516 | 2,800 |
| **OMP** | 155 | 16,605 | 7,589 | 9,016 (**54.3%**) | 2,749 | 1,576 |
| **Antigravity** | 32 | 2,956 | 1,536 | 1,420 (**48.0%**) | 320 | 0 |
| **Codex CLI** | 20 | 618 | 618 | 0 (0.0%) | 0 | 171 |
| **Combined** | **858** | **96,227** | **82,648** | **13,579 (14.1%)** | **4,585** | **4,547** |

> Note: Offline turn/token savings are pattern-based projections (`estimatedOnly: true`), not billed API telemetry.

### 2. Live Paired A/B Benchmark (`claude -p`, 6 Tasks — v0.1.0 Baseline)

Measured via `benchmark/live-ab.ts` on isolated copies of a 16-file TypeScript fixture repo (`benchmark/results/live-ab-summary.json`), comparing native tools (`control`) vs `turnless` MCP + routing rules + workspace snapshot:

| Task | Control Pass | Turnless Pass | Control Turns | Turnless Turns | Turn Delta | Control Time | Turnless Time |
| :--- | :---: | :---: | ---: | ---: | ---: | ---: | ---: |
| `t1-symbol-audit` | Pass | Pass | 7 | 4 | **-3 (-42.9%)** | 17.0s | 22.0s |
| `t2-cross-file-rename` | Pass | Pass | 3 | 3 | 0 (0.0%) | 13.9s | 14.0s |
| `t3-bugfix-and-verify` | Pass | Pass | 5 | 7 | +2 (+40.0%) | 19.7s | 24.3s |
| `t4-multi-check-triage` | Pass | Pass | 5 | 3 | **-2 (-40.0%)** | 19.0s | 15.8s |
| `t5-add-feature-endpoint` | Pass | Pass | 12 | 12 | 0 (0.0%) | 37.4s | 40.3s |
| `t6-config-and-git-inspect` | Pass | Pass | 5 | 4 | **-1 (-20.0%)** | 14.8s | 16.0s |
| **Total (6/6 passed)** | **6/6** | **6/6** | **37** | **33** | **-4 (-10.8%)** | **121.7s** | **132.3s** |

**What this shows honestly:**
- **Read, audit, and multi-check triage tasks** (`t1`, `t4`, `t6`) saw **20%–42.9% fewer turns** because `batch_search`, `batch_outline`, `batch_read`, and `batch_check` replace multi-turn exploration loops.
- **Multi-file edit tasks on Claude Code** (`t2`, `t3`, `t5`) were neutral on average because Claude Code already parallelizes native `Edit` calls within a single turn, and short ~15–40s sessions carry a small MCP tool-schema overhead (`$8.02` control vs `$8.09` turnless across all 6 tasks).

### Reproduce Benchmarks

```bash
npm run verify

# Offline replay (reads local Claude, OMP, Codex, and Antigravity transcripts)
npm run bench:offline -- --out benchmark/results/offline-summary.json

# Live A/B (requires CLI auth and spends API/plan quota)
npm run bench:live -- --host claude --out benchmark/results/live-ab-summary.json
```

---

## License

[MIT](LICENSE)
