# Contributing to turnless

Thanks for contributing! Keep `turnless` zero-runtime-dependency, cross-platform (Linux, macOS, Windows on Node >= 20), and benchmark-honest.

## Development Setup

```bash
git clone https://github.com/anhdt19942020/turnless.git
cd turnless
npm install
npm run verify
```

`npm run verify` runs:
1. `npm run typecheck` (`tsc --noEmit` with strict TypeScript)
2. `npm run build` (`esbuild` bundle into `dist/*.mjs`)
3. `npm test` (`node --test tests/*.test.mjs`)

## Rules for Contributors

- **Zero runtime dependencies:** `"dependencies"` in `package.json` must remain `{}`.
- **Clean code:** prefer guard clauses and early returns, `camelCase`, no debug `console.log` in library/server code (stdout belongs exclusively to MCP JSON-RPC frames in `server.mjs`).
- **Safety first:** any path parameter must pass `resolveSafePath`, any shell command must pass `checkCommandSafety`, and read-only git queries must pass `validateReadOnlyGitArgs`.
- **No unverified claims or PII:** benchmark artifacts must use `assertSanitizedReport` so no local paths, usernames, repo names, or prompt text are ever committed.
