# Security Policy

## Scope & Threat Model

`turnless` runs locally over stdio as an MCP server on behalf of your AI coding host (Claude Code, Cursor, OMP, Antigravity, Codex, DeepSeek Harness, Gemini CLI, or OpenCode). Because `batch_check` and `batch_edit.verify` execute shell commands outside the host's built-in Bash hooks, `turnless` enforces defense-in-depth locally:

1. **Workspace Boundary Containment (`resolveSafePath` & `resolveRootCwd`)**
   - Every file path and sub-`cwd` in `batch_search`, `batch_outline`, `batch_read`, `batch_edit`, and `batch_check` is resolved against `realpath(cwd)` — walking up to the deepest existing ancestor for new files — so `..`, external absolute paths, UNC escapes, and symlinks/junctions pointing outside `cwd` are rejected before any read or write.
   - When started with opt-in `--multi-workspace` (for multi-workspace daemon hosts such as Antigravity user plugins), `resolveRootCwd` requires an existing absolute workspace `cwd` (or infers the `.git` ancestor from absolute file paths), rejects UNC paths and filesystem/OS system roots, and still enforces `resolveSafePath` containment within that resolved workspace.
2. **Default Command Deny List (`checkCommandSafety`)**
   - Fail-closed regex rules block destructive filesystem wipes (`rm -rf`, `del /s`, `rd /s`, `Remove-Item -Recurse -Force`), disk formatting (`mkfs`, `dd of=/dev/`, `format`), privilege escalation (`sudo`, `su`, `doas`, `runas`), `chmod 777`, system power/kill commands, outward or destructive git (`git push`, `git reset --hard`, `git clean -f`, `git branch -D`), outward package/repo actions (`npm publish`, `gh repo delete`), remote pipe-to-shell (`curl ... | sh`, `iwr ... | iex`), `eval`/`Invoke-Expression`, destructive SQL (`DROP DATABASE`, `DROP TABLE`, `TRUNCATE TABLE`), and fork bombs.
   - `TURNLESS_EXTRA_DENY` allows appending custom deny patterns (newlines or `;;`-separated). Invalid custom patterns fail closed.
3. **Read-Only Git Allowlist (`validateReadOnlyGitArgs`)**
   - `batch_search(type: "git")` rejects shell metacharacters outside quotes and restricts execution via `execFile`/`spawn(..., { shell: false })` to a read-only allowlist (`status`, `diff`, `log`, `show`, `branch --list`, `rev-parse`, `ls-files`, `blame`, `shortlog`, `describe`, `tag --list`, `stash list|show`, `grep`), blocking mutating or external-execution flags (`-c`, `-C`, `--git-dir`, `--exec`, `--ext-diff`, `--textconv`, `--output`, `-f`, `-D`).
4. **Session Snapshot Hygiene**
   - `buildWorkspaceSnapshot` never reads `.env*` files and omits `.env*` entries from workspace listings.

## Reporting a Vulnerability

Please report security issues privately via GitHub Security Advisories on `anhdt19942020/turnless` rather than opening a public issue with exploit details.
