import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { capOutput } from '../core/budget.js';
import { DEFAULT_SKIP_DIRS } from '../core/fs-utils.js';

const TOOL_TIP =
  'Tip: Use turnless MCP tools to save turns & tokens: batch_search (multi-query + read-only git), batch_outline (symbols), batch_read (multi-file slices, same-file sections via specs "a.ts:1-40,90-120", whole file by path), batch_edit (atomic multi-file + verify), batch_check (concurrent checks).';
// capOutput clamps any budget below 200 up to 200, so a smaller remainder would overflow maxChars.
const MIN_REST_CHARS = 200;

export interface SnapshotOptions {
  maxChars?: number;
}

function runGitReadOnly(cwd: string, args: string[]): string | null {
  try {
    const out = execFileSync('git', args, {
      cwd,
      timeout: 1000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    return out.trim();
  } catch {
    return null;
  }
}

function detectManifests(cwd: string): string[] {
  const lines: string[] = [];

  const pkgPath = path.join(cwd, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
        name?: string;
        packageManager?: string;
        scripts?: Record<string, string>;
      };
      const scriptKeys = pkg.scripts ? Object.keys(pkg.scripts).slice(0, 10) : [];
      const pm = pkg.packageManager ? ` (${pkg.packageManager})` : '';
      lines.push(`Node${pm}: ${pkg.name ?? path.basename(cwd)}${scriptKeys.length ? ` | scripts: ${scriptKeys.join(', ')}` : ''}`);
    } catch {
      lines.push('Node: package.json (unparseable)');
    }
  }

  const markers: Array<[string, string]> = [
    ['tsconfig.json', 'TypeScript'],
    ['pyproject.toml', 'Python (pyproject.toml)'],
    ['Cargo.toml', 'Rust (Cargo.toml)'],
    ['go.mod', 'Go (go.mod)'],
    ['composer.json', 'PHP (composer.json)'],
    ['Makefile', 'Make'],
  ];

  const found = markers
    .filter(([file]) => fs.existsSync(path.join(cwd, file)))
    .map(([, label]) => label);
  if (found.length > 0) {
    lines.push(`Stack: ${found.join(', ')}`);
  }

  return lines;
}

function collectDepthTwoTree(cwd: string, maxEntries = 40): string[] {
  const out: string[] = [];
  let topEntries: fs.Dirent[];
  try {
    topEntries = fs.readdirSync(cwd, { withFileTypes: true });
  } catch {
    return out;
  }

  topEntries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));

  for (const entry of topEntries) {
    if (out.length >= maxEntries) break;
    if (entry.name.startsWith('.env')) continue; // never surface env file names/details unnecessarily
    if (DEFAULT_SKIP_DIRS.has(entry.name)) continue;

    if (!entry.isDirectory()) {
      out.push(entry.name);
      continue;
    }

    let children: fs.Dirent[] = [];
    try {
      children = fs.readdirSync(path.join(cwd, entry.name), { withFileTypes: true })
        .filter((c) => !c.name.startsWith('.env') && !DEFAULT_SKIP_DIRS.has(c.name))
        .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    } catch {
      children = [];
    }

    const preview = children.slice(0, 8).map((c) => (c.isDirectory() ? `${c.name}/` : c.name));
    const more = children.length > 8 ? `, +${children.length - 8} more` : '';
    out.push(preview.length > 0 ? `${entry.name}/ (${preview.join(', ')}${more})` : `${entry.name}/`);
  }

  return out;
}

function isLinkedGitWorktree(cwd: string): boolean {
  try {
    return fs.lstatSync(path.join(cwd, '.git')).isFile();
  } catch {
    return false;
  }
}

/**
 * Build a compact read-only workspace snapshot for session-start hooks.
 * Never reads `.env*` files or secrets.
 */
export function buildWorkspaceSnapshot(cwd: string, opts: SnapshotOptions = {}): string {
  const maxChars = opts.maxChars ?? 2200;
  const resolvedCwd = path.resolve(cwd);
  if (!fs.existsSync(resolvedCwd)) {
    return `[turnless snapshot] Workspace path not found: ${resolvedCwd}`;
  }

  // The tool tip leads and is never cut: it is the line that steers the agent toward the batch tools. A
  // maxChars below the title + tip (about 300 chars) still returns both; the tip outranks the budget.
  const lead = `[turnless workspace snapshot: ${path.basename(resolvedCwd)}]\n${TOOL_TIP}`;
  const sections: string[] = [];
  if (isLinkedGitWorktree(resolvedCwd)) {
    sections.push(`Root: ${resolvedCwd} (git worktree — use relative paths)`);
  }

  const manifests = detectManifests(resolvedCwd);
  if (manifests.length > 0) {
    sections.push(...manifests);
  }

  const branch = runGitReadOnly(resolvedCwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branch) {
    const status = runGitReadOnly(resolvedCwd, ['status', '--short']) ?? '';
    const dirtyCount = status ? status.split(/\r?\n/).filter(Boolean).length : 0;
    const commits = runGitReadOnly(resolvedCwd, ['log', '-n', '3', '--oneline']);
    sections.push(`Git: ${branch}${dirtyCount > 0 ? ` (${dirtyCount} changed)` : ' (clean)'}`);
    if (commits) {
      sections.push(`Recent commits:\n${commits.split(/\r?\n/).map((l) => `  ${l}`).join('\n')}`);
    }
  }

  const tree = collectDepthTwoTree(resolvedCwd, 40);
  if (tree.length > 0) {
    sections.push(`Layout:\n${tree.map((item) => `  ${item}`).join('\n')}`);
  }

  const restBudget = maxChars - lead.length - 1;
  if (sections.length === 0 || restBudget < MIN_REST_CHARS) return lead;
  return `${lead}\n${capOutput(sections.join('\n'), restBudget).text}`;
}
