# turnless

**Fewer turns, fewer tokens for Claude Code, Cursor & OMP.**

[Tiếng Việt (README.vi.md)](README.vi.md) · [Security Policy](SECURITY.md) · [Contributing](CONTRIBUTING.md)

`turnless` is a **zero-runtime-dependency** TypeScript MCP toolkit that bundles five size-capped, workspace-contained batch tools (`batch_search`, `outline`, `read_ranges`, `apply_edits`, `run_checks`), a session-start workspace snapshot hook/extension, and host-specific tool-routing rules for **Claude Code**, **Cursor**, and **OMP (Oh My Pi)**.

---

## Why `turnless` (and what to realistically expect)

Different coding harnesses have different bottlenecks:

- **Claude Code & Cursor** already issue parallel tool calls inside a single turn and do not run a per-call cloud safety review. Their wins come from **collapsing multi-step research/triage bursts**, **combining multi-file edits with inline `verify`**, **preventing context blowups via strict output caps** (default `8,000` chars / `65,536` bytes), and **skipping cold-start orientation turns** via the session-start snapshot.
- **OMP (Oh My Pi)** exhibits much higher sequential tool bursts in real transcripts, where batching searches, reads, and checks cuts total tool calls substantially.

Every number below is measured directly on this repo's benchmark suite — no synthetic "X% faster" promises.

---

## Quickstart

Requires **Node.js >= 20**.

```bash
# Install for your host (user scope by default)
npx turnless install --host claude
npx turnless install --host cursor
npx turnless install --host omp

# Verify MCP stdio server, 5 tools, rules, and session-start snapshot
npx turnless doctor --host claude

# Cleanly remove only turnless entries (preserves your existing MCPs and hooks)
npx turnless uninstall --host claude
```

### Options

- `--host <claude|cursor|omp>` — target host (required for `install`, `doctor`, `uninstall`)
- `--scope <user|project>` — install into user home (`~/.claude`, `~/.cursor`, `~/.omp/agent`) or current project (`.mcp.json` / `.cursor`)
- `--dry-run` — preview planned changes without writing files
- `--json` — machine-readable `install` / `doctor` output
- `turnless serve` — start the MCP JSON-RPC 2.0 stdio server directly
- `turnless snapshot [--cwd <dir>]` — print the read-only workspace snapshot

### Claude Code Plugin Mode

You can also load the bundled plugin directly without modifying `~/.claude.json`:

```bash
claude --plugin-dir ./claude-plugin
```

---

## What `install` Configures per Host

| Host | MCP Registration | Session-Start Snapshot | Routing Rules |
| :--- | :--- | :--- | :--- |
| **Claude Code** | `~/.claude.json` (`mcpServers.turnless`) + plugin files | `~/.claude/settings.json` (`SessionStart` hook) | `~/.claude/rules/turnless.md` |
| **Cursor** | `~/.cursor/mcp.json` (`mcpServers.turnless`) | `~/.cursor/hooks.json` (`sessionStart` hook) | `~/.cursor/rules/turnless.mdc` (`alwaysApply: true`) |
| **OMP** | `~/.omp/agent/mcp.json` (`mcpServers.turnless`) | `~/.omp/agent/extensions/turnless-snapshot.js` (`before_agent_start`) | `~/.omp/agent/rules/turnless.md` (`alwaysApply: true`) |

All JSON merges create a one-time `.bak-turnless` backup and preserve existing user servers and hooks.

---

## The 5 MCP Tools

Every tool enforces workspace `cwd` containment (`resolveSafePath`) and output budgeting (`capOutput`, default `8,000` chars, max `32,000` chars).

| Tool | Purpose | Key Inputs |
| :--- | :--- | :--- |
| `batch_search` | Run 1–20 `text`, `regex`, `glob`, or read-only `git` queries in one call (uses `rg` when present with pure-Node fallback) | `queries`, `cwd`, `maxChars` |
| `outline` | Extract 1-based `[startLine, endLine]` symbol ranges across 1–40 files (TS/JS, Python, Go, Rust, Java/C#/PHP, MD, JSON, YAML, CSS, HTML) | `paths`, `cwd`, `maxChars` |
| `read_ranges` | Read targeted line slices across multiple files (`files` objects or shorthand `"src/a.ts:1-40,90-120"`) | `files` / `specs`, `cwd`, `maxChars` |
| `apply_edits` | Atomic multi-file hunks/creates (`dryRun`, CRLF/LF preservation, full rollback on error) + optional inline `verify` command | `edits`, `dryRun`, `verify`, `verifyTimeoutSec`, `maxChars` |
| `run_checks` | Run 1–12 commands concurrently (`concurrency` 1–8) with `compact` error-focused or `full` output | `commands`, `concurrency`, `timeoutSec`, `outputMode`, `maxChars` |

---

## Security Model

Because MCP shell tools sit outside host-level Bash permission hooks, `turnless` enforces fail-closed local guards ([SECURITY.md](SECURITY.md)):

- **Path & symlink containment:** `resolveSafePath` resolves `realpath` up to the deepest existing ancestor, rejecting `..` traversal, external absolute/UNC paths, null bytes, and symlinks/junctions pointing outside `cwd`.
- **Default command deny list:** `run_checks` and `apply_edits.verify` reject destructive filesystem deletes (`rm -rf`, `del /s`, `rd /s`, `Remove-Item -Recurse -Force`), disk formatting (`mkfs`, `dd of=/dev/`), privilege escalation (`sudo`, `su`, `doas`, `runas`), `chmod 777`, `taskkill /f` / `shutdown`, outward or destructive git (`git push`, `git reset --hard`, `git clean -f`, `git branch -D`), `npm publish`, `curl | sh`, `iwr | iex`, `eval`/`Invoke-Expression`, destructive SQL (`DROP DATABASE`, `DROP TABLE`, `TRUNCATE TABLE`), and fork bombs. Extend via `TURNLESS_EXTRA_DENY`.
- **Read-only git allowlist:** `batch_search(type: "git")` rejects shell metacharacters and restricts `execArgs('git', ..., { shell: false })` to safe read-only subcommands and flags.
- **Snapshot privacy:** `buildWorkspaceSnapshot` ignores `.env*` files.

---

## Benchmarks

### 1. Offline Transcript Replay (786 Real Local Sessions)

Measured via `benchmark/offline-analyze.ts` over real local Claude Code and OMP `.jsonl` transcripts (`benchmark/results/offline-summary.json`, sanitized, zero paths/prompts):

| Host | Sessions | Total Tool Calls | Projected Turnless Calls | Calls Saved | Est. Turns Saved | Oversized Outputs (>8k chars) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| **Claude Code** | 635 | 75,908 | 72,777 | 3,131 (**4.1%**) | 1,512 | 2,787 |
| **OMP** | 151 | 16,058 | 7,443 | 8,615 (**53.6%**) | 2,653 | 1,487 |
| **Combined** | **786** | **91,966** | **80,220** | **11,746 (12.8%)** | **4,165** | **4,274** |

> Note: Offline turn/token savings are pattern-based projections (`estimatedOnly: true`), not billed API telemetry.

### 2. Live Paired A/B Benchmark (`claude -p`, 6 Tasks)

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
- **Read, audit, and multi-check triage tasks** (`t1`, `t4`, `t6`) saw **20%–42.9% fewer turns** because `batch_search`, `outline`, `read_ranges`, and `run_checks` replace multi-turn exploration loops.
- **Multi-file edit tasks on Claude Code** (`t2`, `t3`, `t5`) were neutral on average because Claude Code already parallelizes native `Edit` calls within a single turn, and short ~15–40s sessions carry a small MCP tool-schema overhead (`$8.02` control vs `$8.09` turnless across all 6 tasks).

### Reproduce Benchmarks

```bash
npm run verify

# Offline replay (reads local ~/.claude/projects and ~/.omp/agent/sessions)
npm run bench:offline -- --out benchmark/results/offline-summary.json

# Live A/B (requires Claude Code CLI auth and spends API/plan quota)
npm run bench:live -- --out benchmark/results/live-ab-summary.json
```

---

## License

[MIT](LICENSE)
