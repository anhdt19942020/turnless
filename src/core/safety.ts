import fs from 'node:fs';
import path from 'node:path';

export interface SafePathSuccess {
  ok: true;
  resolved: string;
  relative: string;
}

export interface SafePathFailure {
  ok: false;
  error: string;
}

export type SafePathResult = SafePathSuccess | SafePathFailure;

export interface CommandSafetyResult {
  allowed: boolean;
  rule?: string;
  reason?: string;
}

export interface GitArgsValidation {
  ok: boolean;
  args?: string[];
  error?: string;
}

const IS_WINDOWS = process.platform === 'win32';

function isUncPath(rawPath: string): boolean {
  return IS_WINDOWS && /^[/\\]{2}/.test(rawPath);
}

function isQualifiedAbsolutePath(rawPath: string): boolean {
  return IS_WINDOWS ? /^[A-Za-z]:[\\/]/.test(rawPath) : path.isAbsolute(rawPath);
}

function normalizeForCompare(p: string): string {
  const normalized = path.resolve(p);
  return IS_WINDOWS ? normalized.toLowerCase() : normalized;
}

function isInsideBoundary(rootReal: string, candidate: string): boolean {
  const rootCmp = normalizeForCompare(rootReal);
  const candCmp = normalizeForCompare(candidate);
  const rel = path.relative(rootCmp, candCmp);
  if (rel === '') return true;
  if (rel.startsWith('..') || path.isAbsolute(rel)) return false;
  return true;
}

function resolveWithDeepestExistingAncestor(targetPath: string): string {
  let current = path.resolve(targetPath);
  const tailSegments: string[] = [];

  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    tailSegments.unshift(path.basename(current));
    current = parent;
  }

  const realBase = fs.existsSync(current) ? fs.realpathSync(current) : current;
  return tailSegments.length > 0 ? path.join(realBase, ...tailSegments) : realBase;
}

function formatBoundaryError(targetPath: string, cwdReal: string, viaSymlink: boolean): string {
  const detail = viaSymlink
    ? `Path escapes workspace boundary via symlink/junction: ${targetPath}`
    : `Path escapes workspace boundary: ${targetPath}`;
  return `${detail} (workspace is ${cwdReal}; use a path relative to it)`;
}

/**
 * Resolve a user-supplied path and guarantee it stays within `cwd`,
 * resolving symlinks/junctions on the deepest existing ancestor.
 */
export function resolveSafePath(cwd: string, targetPath: string): SafePathResult {
  if (typeof targetPath !== 'string' || targetPath.length === 0) {
    return { ok: false, error: 'Path must be a non-empty string' };
  }
  if (targetPath.includes('\0') || cwd.includes('\0')) {
    return { ok: false, error: 'Path contains null byte' };
  }

  const cwdResolved = path.resolve(cwd);
  let cwdReal: string;
  try {
    cwdReal = fs.realpathSync(cwdResolved);
  } catch {
    return { ok: false, error: `Workspace cwd does not exist: ${cwd}` };
  }

  if (isUncPath(targetPath) && !isUncPath(cwdReal)) {
    return { ok: false, error: `UNC path is outside workspace: ${targetPath}` };
  }

  const isAbs = path.isAbsolute(targetPath);
  const lexical = isAbs ? path.resolve(targetPath) : path.resolve(cwdReal, targetPath);

  if (!isAbs && !isInsideBoundary(cwdReal, lexical)) {
    return { ok: false, error: formatBoundaryError(targetPath, cwdReal, false) };
  }

  let resolvedReal: string;
  try {
    resolvedReal = resolveWithDeepestExistingAncestor(lexical);
  } catch (err) {
    return { ok: false, error: `Failed to resolve path ${targetPath}: ${(err as Error).message}` };
  }

  if (!isInsideBoundary(cwdReal, resolvedReal)) {
    const wasLexicallyInside = isInsideBoundary(cwdReal, lexical) || isInsideBoundary(cwdResolved, lexical);
    return { ok: false, error: formatBoundaryError(targetPath, cwdReal, wasLexicallyInside) };
  }

  const rel = path.relative(cwdReal, resolvedReal) || '.';
  return { ok: true, resolved: resolvedReal, relative: rel.replace(/\\/g, '/') };
}

interface DenyRule {
  id: string;
  pattern: RegExp;
  reason: string;
}

const DB_DESTRUCTIVE_PATTERN = new RegExp(
  [
    '\\b(?:DROP\\s+(?:DATABASE|SCHEMA|TABLE)',
    'TRUNCATE\\s+TABLE',
    'migrate:' + 'fresh',
    'db:' + 'wipe)\\b',
  ].join('|'),
  'i',
);

const DEFAULT_DENY_RULES: DenyRule[] = [
  {
    id: 'fs-wipe-unix',
    pattern: /(?:^|[;&|(\n\s])rm\b(?=[^\n;&|]*(?:\s-[a-z]*r|\s--recursive))(?=[^\n;&|]*(?:\s-[a-z]*f|\s--force))/i,
    reason: 'Recursive forced deletion via rm is blocked by default',
  },
  {
    id: 'fs-wipe-win',
    pattern: /(?:^|[;&|(\s])(?:del|erase)\b[^\n]*\/[sq]\b|(?:^|[;&|(\s])(?:rd|rmdir)\b[^\n]*\/s\b|\bRemove-Item\b[^\n]*-Recurse\b[^\n]*-Force\b/i,
    reason: 'Recursive/quiet Windows deletion is blocked by default',
  },
  {
    id: 'disk-format',
    pattern: /(?:^|[;&|(\s])(?:mkfs(?:\.[a-z0-9]+)?|wipefs|shred|diskpart)\b|(?:^|[;&|(\s])format\s+[a-z]:|\bdd\b[^\n]*\bof=\/dev\//i,
    reason: 'Disk formatting and raw device writes are blocked',
  },
  {
    id: 'privilege-escalation',
    pattern: /(?:^|[;&|(\s])(?:sudo|doas|runas)\b|(?:^|[;&|(\s])su(?:\s+-|\s+root)?(?:\s|$)/i,
    reason: 'Privilege escalation commands are blocked',
  },
  {
    id: 'perm-unsafe',
    pattern: /\bchmod\s+(?:-R\s+)?0?777\b|\bchown\s+-R\s+root\b/i,
    reason: 'Blanket world-writable permissions or root chown are blocked',
  },
  {
    id: 'system-power',
    pattern: /(?:^|[;&|(\s])(?:shutdown|reboot|halt|poweroff|init\s+[06])\b|\btaskkill\b[^\n]*\/f\b|\bkill\s+-9\s+(?:-1|1)\b/i,
    reason: 'System power/init or forced process termination commands are blocked',
  },
  {
    id: 'git-destructive-or-outward',
    pattern: /\bgit(?:\s+(?:-[Cc]\s+[^\s;&|]+|--(?:git-dir|work-tree|exec-path|namespace|super-prefix|config-env)(?:=[^\s;&|]+|\s+[^\s;&|]+)|--(?:no-pager|bare|literal-pathspecs|glob-pathspecs|noglob-pathspecs|icase-pathspecs|no-replace-objects|no-optional-locks|paginate)))*\s+(?:push|reset\s+--hard|clean\s+-[a-z]*f[a-z]*|branch\s+-D|reflog\s+expire|gc\s+--prune=now)\b/i,
    reason: 'Outward git push and destructive git history/clean operations are blocked',
  },
  {
    id: 'pkg-repo-destructive',
    pattern: /\b(?:gh\s+repo\s+delete|npm\s+(?:publish|unpublish))\b/i,
    reason: 'Outward package publish or repository deletion is blocked',
  },
  {
    id: 'pipe-to-shell',
    pattern: /\b(?:curl|wget)\b[^\n|]*\|\s*(?:env\s+)?(?:(?:\/[^\s|;&]+)*\/)?(?:sh|bash|zsh|dash|ksh|pwsh|powershell)\b|\b(?:iwr|Invoke-WebRequest|irm|Invoke-RestMethod)\b[^\n|]*\|\s*(?:iex|Invoke-Expression)\b/i,
    reason: 'Piping remote downloads directly into a shell is blocked',
  },
  {
    id: 'eval-exec',
    pattern: /(?:^|[;&|(\n\s])(?:Invoke-Expression|iex)\b|(?:^|[;&|(\n]\s*)eval\s+/i,
    reason: 'Dynamic shell eval / Invoke-Expression is blocked',
  },
  {
    id: 'db-destructive',
    pattern: DB_DESTRUCTIVE_PATTERN,
    reason: 'Destructive database statements are blocked',
  },
  {
    id: 'fork-bomb',
    pattern: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
    reason: 'Fork bomb pattern is blocked',
  },
];

/**
 * Fail-closed command safety check for `batch_check` and `batch_edit.verify`.
 */
export function checkCommandSafety(command: string): CommandSafetyResult {
  if (typeof command !== 'string' || command.trim().length === 0) {
    return { allowed: false, rule: 'empty-command', reason: 'Command must be a non-empty string' };
  }
  if (command.includes('\0')) {
    return { allowed: false, rule: 'null-byte', reason: 'Command contains null byte' };
  }

  for (const rule of DEFAULT_DENY_RULES) {
    if (rule.pattern.test(command)) {
      return { allowed: false, rule: rule.id, reason: rule.reason };
    }
  }

  const extraDeny = process.env.TURNLESS_EXTRA_DENY;
  if (extraDeny && extraDeny.trim().length > 0) {
    const patterns = extraDeny.split(/\r?\n|;;/).map((p) => p.trim()).filter(Boolean);
    for (const pat of patterns) {
      let regex: RegExp;
      try {
        regex = new RegExp(pat, 'i');
      } catch {
        return {
          allowed: false,
          rule: 'invalid-extra-deny',
          reason: 'Invalid regex in TURNLESS_EXTRA_DENY; failing closed',
        };
      }
      if (regex.test(command)) {
        return {
          allowed: false,
          rule: 'custom-extra-deny',
          reason: `Command matched TURNLESS_EXTRA_DENY pattern: ${pat}`,
        };
      }
    }
  }

  return { allowed: true };
}

const SHELL_META_RE = /[;&|`$><\r\n]/;

function tokenizeArgs(raw: string): { ok: true; args: string[] } | { ok: false; error: string } {
  const args: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let hasToken = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === '\\' && quote === '"' && i + 1 < raw.length) {
        current += raw[++i];
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }

    if (SHELL_META_RE.test(ch)) {
      return { ok: false, error: `Shell metacharacter "${ch}" is not allowed in git query` };
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }

    if (/\s/.test(ch)) {
      if (hasToken) {
        args.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }

    current += ch;
    hasToken = true;
  }

  if (quote) {
    return { ok: false, error: 'Unterminated quote in git query' };
  }
  if (hasToken) {
    args.push(current);
  }
  return { ok: true, args };
}

const ALLOWED_GIT_SUBCOMMANDS = new Set([
  'status',
  'diff',
  'log',
  'show',
  'branch',
  'rev-parse',
  'ls-files',
  'blame',
  'shortlog',
  'describe',
  'tag',
  'stash',
  'grep',
  'rev-list',
  'remote',
]);

const ALLOWED_REMOTE_FLAGS = new Set(['-v', '--verbose']);

const DISALLOWED_GIT_FLAGS = new Set([
  '-d',
  '-D',
  '-f',
  '--force',
  '--delete',
  '-m',
  '-M',
  '--move',
  '--copy',
  '-c',
  '-C',
  '--config-env',
  '--git-dir',
  '--work-tree',
  '--exec-path',
  '--exec',
  '--output',
  '--ext-diff',
  '--textconv',
  '--upload-pack',
  '--receive-pack',
  '--edit',
  '-e',
  '--no-index',
  '--unset-upstream',
  '--set-upstream-to',
  '--edit-description',
  // `git grep -O<cmd>` / `--open-files-in-pager=<cmd>` runs an arbitrary program.
  '-O',
  '--open-files-in-pager',
]);

// Git accepts any unambiguous prefix of a long option (`--open-files-in-p` = `--open-files-in-pager`), so an
// exact-match denylist is not enough for long flags that run programs or write files.
const DANGEROUS_LONG_GIT_FLAGS = [...DISALLOWED_GIT_FLAGS].filter((f) => f.startsWith('--'));
// Real options that happen to be a prefix of a dangerous one; git matches them exactly, not as abbreviations.
const EXACT_SAFE_LONG_GIT_FLAGS = new Set(['--text']);

// `--x`: git resolves even a one-letter prefix when it is unique among the command's options.
const MIN_ABBREVIATED_LONG_FLAG_LENGTH = 3;

/** True when git could read `longName` as an abbreviation of one of `flags`. */
function abbreviatesAny(longName: string, flags: readonly string[], exactSafe: ReadonlySet<string>): boolean {
  if (!longName.startsWith('--') || longName.length < MIN_ABBREVIATED_LONG_FLAG_LENGTH || exactSafe.has(longName)) return false;
  return flags.some((flag) => flag.startsWith(longName));
}

function isAbbreviatedDangerousLongFlag(token: string): boolean {
  return abbreviatesAny(token, DANGEROUS_LONG_GIT_FLAGS, EXACT_SAFE_LONG_GIT_FLAGS);
}

interface RefusedFlags {
  short: readonly string[];
  long: readonly string[];
  // Real options of this subcommand that are a prefix of a refused one; git matches them exactly.
  exactSafe?: ReadonlySet<string>;
  reason: string;
}

const NO_EXACT_SAFE: ReadonlySet<string> = new Set();

// Per-subcommand flags that read outside the workspace, write .git/index, or print diffs through repo drivers.
const SUBCOMMAND_REFUSED_FLAGS: Readonly<Record<string, RefusedFlags>> = {
  status: { short: ['-v'], long: ['--verbose'], reason: 'prints a diff; use diff instead' },
  describe: { short: [], long: ['--dirty', '--broken'], reason: 'rewrites the index' },
  blame: {
    short: ['-S'],
    long: ['--contents', '--ignore-revs-file'],
    exactSafe: new Set(['--ignore-rev']),
    reason: 'reads a file outside the repository',
  },
  'ls-files': {
    short: ['-X'],
    long: ['--exclude-from', '--exclude-per-directory'],
    exactSafe: new Set(['--exclude']),
    reason: 'reads a file outside the repository',
  },
  grep: { short: [], long: ['--file'], reason: 'reads a file outside the repository' },
};

/** Match a refused flag in any form git accepts: bundled short letters or an unambiguous long prefix. */
function matchesRefusedFlag(arg: string, refused: RefusedFlags): boolean {
  if (expandFlagTokens(arg).some((token) => refused.short.includes(token))) return true;
  const longName = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg;
  return abbreviatesAny(longName, refused.long, refused.exactSafe ?? NO_EXACT_SAFE);
}

function expandFlagTokens(arg: string): string[] {
  const flagName = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg;
  if (!flagName.startsWith('-') || flagName.startsWith('--')) return [flagName];
  // Short flags bundle with digits and attached values (`-nO/bin/sh`, `-1O<cmd>`), and where the value starts
  // depends on each option's arity. Fail closed: treat every letter in the token as a flag, accepting that a
  // rare attached value such as `-Sfoo` is refused (pass it as a separate argument instead).
  const letters = flagName.slice(1).replace(/[^a-zA-Z]/g, '');
  if (letters.length === 0) return [flagName];
  return letters.split('').map((ch) => `-${ch}`);
}

const ALLOWED_TAG_FLAGS = new Set([
  '-l',
  '--list',
  '-v',
  '--verify',
  '--contains',
  '--no-contains',
  '--points-at',
  '--merged',
  '--no-merged',
  '-n',
  '--sort',
  '--format',
  '--color',
  '--no-color',
  '-i',
  '--ignore-case',
]);

const ALLOWED_BRANCH_FLAGS = new Set([
  '-l',
  '--list',
  '-a',
  '--all',
  '-r',
  '--remotes',
  '-v',
  '--verbose',
  '--show-current',
  '--contains',
  '--no-contains',
  '--merged',
  '--no-merged',
  '--points-at',
  '--sort',
  '--format',
  '--color',
  '--no-color',
  '--abbrev',
  '--no-abbrev',
  '-i',
  '--ignore-case',
]);

/**
 * Validate arguments for read-only `batch_search(type: "git")` queries.
 */
export function validateReadOnlyGitArgs(rawArgs: string): GitArgsValidation {
  const tokenized = tokenizeArgs(rawArgs.trim());
  if (!tokenized.ok) {
    return { ok: false, error: tokenized.error };
  }

  // Agents often copy the full shell form ("git status --short"); the leading program name adds nothing.
  const args = tokenized.args[0] === 'git' ? tokenized.args.slice(1) : tokenized.args;
  if (args.length === 0) {
    return { ok: false, error: 'Git query must specify a read-only subcommand (e.g. "status --short")' };
  }

  const subcommand = args[0]!;
  if (!ALLOWED_GIT_SUBCOMMANDS.has(subcommand)) {
    return { ok: false, error: `Git subcommand "${subcommand}" is not in the read-only allowlist` };
  }

  for (const arg of args) {
    for (const token of expandFlagTokens(arg)) {
      if (DISALLOWED_GIT_FLAGS.has(token) || isAbbreviatedDangerousLongFlag(token)) {
        return { ok: false, error: `Disallowed git flag: ${token}` };
      }
      if (token.startsWith('--output') || token.startsWith('--exec')) {
        return { ok: false, error: `Disallowed git flag: ${token}` };
      }
    }
  }

  if (subcommand === 'stash') {
    const stashSub = args[1];
    if (stashSub !== 'list' && stashSub !== 'show') {
      return { ok: false, error: 'Only "stash list" and "stash show" are allowed' };
    }
  }

  const refused = SUBCOMMAND_REFUSED_FLAGS[subcommand];
  const refusedArg = refused && args.slice(1).find((a) => matchesRefusedFlag(a, refused));
  if (refused && refusedArg) {
    return { ok: false, error: `Disallowed git ${subcommand} flag: ${refusedArg} (${refused.reason})` };
  }

  // `remote` subcommands (add, remove, set-url, prune, update) change config or hit the network; only listing is allowed.
  if (subcommand === 'remote') {
    const rest = args.slice(1);
    if (rest.some((a) => !ALLOWED_REMOTE_FLAGS.has(a))) {
      return { ok: false, error: 'Only "remote" and "remote -v" are allowed' };
    }
  }

  const listOnly = LIST_ONLY_SUBCOMMANDS[subcommand];
  const listOnlyError = listOnly && validateListOnlyArgs(subcommand, args.slice(1), listOnly);
  if (listOnlyError) {
    return { ok: false, error: listOnlyError };
  }

  return { ok: true, args };
}

interface ListOnlySpec {
  allowed: ReadonlySet<string>;
  // Flags whose presence selects a read-only mode in which positionals are filters, not names to create.
  readOnlyModeFlags: ReadonlySet<string>;
  positionalError: string;
}

// Value-taking options (required value, or a commit that defaults only when nothing follows). Without `=`,
// git consumes the next argument as the value even when it looks like a flag (`--format -l` sets the format to "-l").
const VALUE_TAKING_LIST_FLAGS: ReadonlySet<string> = new Set([
  '--sort', '--format', '--contains', '--no-contains', '--merged', '--no-merged', '--points-at',
]);

const LIST_ONLY_SUBCOMMANDS: Readonly<Record<string, ListOnlySpec>> = {
  tag: {
    allowed: ALLOWED_TAG_FLAGS,
    readOnlyModeFlags: new Set(['-l', '--list', '-v', '--verify']),
    positionalError: 'Creating or modifying git tags is not allowed; pass --list or --verify to filter tags',
  },
  branch: {
    allowed: ALLOWED_BRANCH_FLAGS,
    readOnlyModeFlags: new Set(['-l', '--list']),
    positionalError: 'Creating git branches is not allowed; pass --list or omit branch names',
  },
};

/** Walk `branch`/`tag` arguments the way git parses them, so a flag swallowed as a value cannot select list mode. */
function validateListOnlyArgs(subcommand: string, rest: readonly string[], spec: ListOnlySpec): string | undefined {
  let isReadOnlyMode = false;
  let hasPositional = false;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (!arg.startsWith('-')) {
      hasPositional = true;
      continue;
    }
    const tokens = expandFlagTokens(arg);
    const refusedToken = tokens.find((token) => !spec.allowed.has(token));
    if (refusedToken) return `Disallowed git ${subcommand} flag: ${refusedToken}`;
    if (tokens.some((token) => spec.readOnlyModeFlags.has(token))) isReadOnlyMode = true;
    if (!arg.includes('=') && VALUE_TAKING_LIST_FLAGS.has(arg)) i++;
  }
  return hasPositional && !isReadOnlyMode ? spec.positionalError : undefined;
}

export interface ResolveRootCwdOptions {
  multiWorkspace?: boolean;
  candidatePaths?: readonly string[];
}

function validateMultiWorkspaceDir(rawDir: string): { ok: true; cwd: string } | { ok: false; error: string } {
  const trimmed = rawDir.trim();
  if (trimmed.length === 0 || trimmed.includes('\0')) {
    return { ok: false, error: 'cwd must be a non-empty string' };
  }
  if (isUncPath(trimmed)) {
    return { ok: false, error: `Refusing UNC path as workspace: ${rawDir}` };
  }
  if (!isQualifiedAbsolutePath(trimmed)) {
    return { ok: false, error: `Multi-workspace cwd must be an absolute path: ${rawDir}` };
  }

  let realDir: string;
  try {
    realDir = fs.realpathSync(path.resolve(trimmed));
  } catch {
    return { ok: false, error: `cwd is not an existing directory: ${rawDir}` };
  }

  if (!fs.statSync(realDir).isDirectory()) {
    return { ok: false, error: `cwd is not an existing directory: ${rawDir}` };
  }
  if (isUncPath(realDir)) {
    return { ok: false, error: `Refusing UNC path as workspace: ${rawDir}` };
  }

  const rawSystemRoots = IS_WINDOWS
    ? [path.resolve(process.env.SystemRoot?.trim() || 'C:\\Windows')]
    : ['/etc', '/proc', '/sys', '/dev', '/System', '/usr', '/bin', '/sbin'];
  const blockedSystemRoots = rawSystemRoots.map((dir) => {
    try {
      return fs.realpathSync(dir);
    } catch {
      return dir;
    }
  });
  if (path.dirname(realDir) === realDir || blockedSystemRoots.some((sysDir) => isInsideBoundary(sysDir, realDir))) {
    return { ok: false, error: `Refusing unsafe root directory as workspace: ${rawDir}` };
  }
  return { ok: true, cwd: realDir };
}

function commonAncestorDir(dirs: readonly string[]): string {
  const splitParts = dirs.map((d) => path.resolve(d).split(path.sep));
  const minLen = Math.min(...splitParts.map((p) => p.length));
  const shared: string[] = [];

  for (let i = 0; i < minLen; i++) {
    const seg = splitParts[0]![i]!;
    const matches = splitParts.every((parts) => {
      const candidate = parts[i]!;
      return IS_WINDOWS ? candidate.toLowerCase() === seg.toLowerCase() : candidate === seg;
    });
    if (!matches) break;
    shared.push(seg);
  }

  if (shared.length === 0) return '';
  if (IS_WINDOWS && shared.length === 1 && /^[A-Za-z]:$/.test(shared[0]!)) {
    return `${shared[0]!}${path.sep}`;
  }
  if (!IS_WINDOWS && shared.length === 1 && shared[0] === '') {
    return path.sep;
  }
  return shared.join(path.sep);
}

function hasSymlinkSegmentBetween(ancestor: string, descendant: string): boolean {
  const rel = path.relative(ancestor, descendant);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  let current = ancestor;
  for (const part of rel.split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) {
        return true;
      }
    } catch {
      return false;
    }
  }
  return false;
}

function inferMultiWorkspaceRoot(candidatePaths: readonly string[]): string | null {
  if (candidatePaths.length === 0) return null;

  const candidateDirs: string[] = [];
  for (const raw of candidatePaths) {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed.includes('\0') || isUncPath(trimmed) || !isQualifiedAbsolutePath(trimmed)) {
      return null;
    }

    // Start from the lexical path (stopping above any missing tail or leaf symlink)
    // and later ignore inner .git roots reached through a symlink inside an enclosing repo.
    const lexical = path.resolve(trimmed);
    let dir = fs.existsSync(lexical) && fs.lstatSync(lexical).isDirectory()
      ? lexical
      : path.dirname(lexical);
    while (!fs.existsSync(dir) || fs.lstatSync(dir).isSymbolicLink()) {
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    if (!fs.existsSync(dir) || !fs.lstatSync(dir).isDirectory()) {
      return null;
    }
    candidateDirs.push(dir);
  }

  const common = commonAncestorDir(candidateDirs);
  if (!common || path.dirname(common) === common) {
    return null;
  }

  const gitRoots: string[] = [];
  let cursor = common;
  while (path.dirname(cursor) !== cursor) {
    if (fs.existsSync(path.join(cursor, '.git'))) {
      gitRoots.push(cursor);
    }
    cursor = path.dirname(cursor);
  }
  if (gitRoots.length === 0) {
    return null;
  }

  for (let i = 0; i < gitRoots.length; i++) {
    const innerRoot = gitRoots[i]!;
    const crossesSymlinkFromOuterRepo = gitRoots
      .slice(i + 1)
      .some((outerRoot) => hasSymlinkSegmentBetween(outerRoot, innerRoot));
    if (!crossesSymlinkFromOuterRepo) {
      return innerRoot;
    }
  }
  return gitRoots[gitRoots.length - 1]!;
}

/**
 * Validate and resolve an optional `cwd` parameter within workspace or multi-workspace rules.
 */
export function resolveRootCwd(
  rawCwd: unknown,
  defaultCwd: string,
  opts?: ResolveRootCwdOptions,
): { ok: true; cwd: string } | { ok: false; error: string } {
  if (opts?.multiWorkspace) {
    if (rawCwd !== undefined) {
      if (typeof rawCwd !== 'string' || rawCwd.trim().length === 0) {
        return { ok: false, error: 'cwd must be a non-empty string' };
      }
      return validateMultiWorkspaceDir(rawCwd);
    }
    const inferred = inferMultiWorkspaceRoot(opts.candidatePaths ?? []);
    if (inferred) {
      return validateMultiWorkspaceDir(inferred);
    }
    return {
      ok: false,
      error: 'Missing required cwd: pass the active workspace root directory as an absolute path in "cwd" (e.g. "D:/projects/my-app")',
    };
  }

  if (rawCwd === undefined) {
    const check = resolveSafePath(defaultCwd, '.');
    if (!check.ok) return { ok: false, error: check.error };
    if (!fs.existsSync(check.resolved) || !fs.statSync(check.resolved).isDirectory()) {
      return { ok: false, error: `Workspace cwd is not a directory: ${defaultCwd}` };
    }
    return { ok: true, cwd: check.resolved };
  }
  if (typeof rawCwd !== 'string' || rawCwd.trim().length === 0) {
    return { ok: false, error: 'cwd must be a non-empty string' };
  }
  const check = resolveSafePath(defaultCwd, rawCwd);
  if (!check.ok) return { ok: false, error: check.error };
  if (!fs.existsSync(check.resolved) || !fs.statSync(check.resolved).isDirectory()) {
    return { ok: false, error: `cwd is not an existing directory: ${rawCwd}` };
  }
  return { ok: true, cwd: check.resolved };
}
