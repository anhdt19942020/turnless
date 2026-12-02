import fs from 'node:fs';
import { capOutput, clampMaxChars } from '../core/budget.js';
import { isBinaryBuffer } from '../core/fs-utils.js';
import { resolveSafePath } from '../core/safety.js';
import type { McpToolDefinition, ToolCallResult } from '../mcp/server.js';

interface FileRangeRequest {
  path: string;
  ranges: Array<[number, number]>;
}

const MAX_FILE_REQUESTS = 40;
const MAX_RANGES_PER_FILE = 30;
const MAX_READ_FILE_BYTES = 8 * 1024 * 1024;
const SPEC_RE = /^(.*):(\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*)$/;

function parseSpecString(spec: string): { ok: true; req: FileRangeRequest } | { ok: false; error: string } {
  const trimmed = spec.trim();
  const match = SPEC_RE.exec(trimmed);
  if (!match) {
    return {
      ok: false,
      error: `Invalid range spec "${spec}"; expected "path/to/file:start-end,start2-end2"`,
    };
  }

  const filePath = match[1]!.trim();
  const rangePart = match[2]!;
  if (!filePath) {
    return { ok: false, error: `Missing file path in range spec "${spec}"` };
  }

  const ranges: Array<[number, number]> = [];
  for (const token of rangePart.split(',')) {
    const dashIdx = token.indexOf('-');
    if (dashIdx === -1) {
      const line = Number.parseInt(token, 10);
      ranges.push([line, line]);
    } else {
      const start = Number.parseInt(token.slice(0, dashIdx), 10);
      const end = Number.parseInt(token.slice(dashIdx + 1), 10);
      ranges.push([start, end]);
    }
  }

  return { ok: true, req: { path: filePath, ranges } };
}

function normalizeRequests(args: Record<string, unknown>): {
  ok: true;
  requests: FileRangeRequest[];
} | {
  ok: false;
  error: string;
} {
  const requests: FileRangeRequest[] = [];

  if (args.files !== undefined) {
    if (!Array.isArray(args.files)) {
      return { ok: false, error: 'files must be an array of { path, ranges }' };
    }
    for (let i = 0; i < args.files.length; i++) {
      const item = args.files[i];
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        return { ok: false, error: `files[${i}] must be an object` };
      }
      const obj = item as Record<string, unknown>;
      if (typeof obj.path !== 'string' || obj.path.trim().length === 0) {
        return { ok: false, error: `files[${i}].path must be a non-empty string` };
      }
      if (!Array.isArray(obj.ranges) || obj.ranges.length === 0) {
        return { ok: false, error: `files[${i}].ranges must be a non-empty array of [start, end]` };
      }
      if (obj.ranges.length > MAX_RANGES_PER_FILE) {
        return { ok: false, error: `files[${i}].ranges exceeds max ${MAX_RANGES_PER_FILE} ranges` };
      }

      const ranges: Array<[number, number]> = [];
      for (let r = 0; r < obj.ranges.length; r++) {
        const pair = obj.ranges[r];
        if (
          !Array.isArray(pair) ||
          pair.length !== 2 ||
          typeof pair[0] !== 'number' ||
          typeof pair[1] !== 'number' ||
          !Number.isFinite(pair[0]) ||
          !Number.isFinite(pair[1])
        ) {
          return { ok: false, error: `files[${i}].ranges[${r}] must be [startLine, endLine]` };
        }
        ranges.push([Math.floor(pair[0]), Math.floor(pair[1])]);
      }

      requests.push({ path: obj.path, ranges });
    }
  }

  if (args.specs !== undefined) {
    if (!Array.isArray(args.specs)) {
      return { ok: false, error: 'specs must be an array of "path:start-end" strings' };
    }
    for (let i = 0; i < args.specs.length; i++) {
      const rawSpec = args.specs[i];
      if (typeof rawSpec !== 'string') {
        return { ok: false, error: `specs[${i}] must be a string` };
      }
      const parsed = parseSpecString(rawSpec);
      if (!parsed.ok) {
        return { ok: false, error: parsed.error };
      }
      if (parsed.req.ranges.length > MAX_RANGES_PER_FILE) {
        return { ok: false, error: `specs[${i}] exceeds max ${MAX_RANGES_PER_FILE} ranges` };
      }
      requests.push(parsed.req);
    }
  }

  if (requests.length === 0) {
    return { ok: false, error: 'Provide at least one entry in files or specs' };
  }
  if (requests.length > MAX_FILE_REQUESTS) {
    return { ok: false, error: `Too many file requests (${requests.length}); max is ${MAX_FILE_REQUESTS}` };
  }

  return { ok: true, requests };
}

function formatRangeBlock(relPath: string, lines: string[], rawStart: number, rawEnd: number): string {
  const totalLines = lines.length;
  if (totalLines === 0) {
    return `=== ${relPath}:${rawStart}-${rawEnd} ===\n[out of bounds: file is empty (0 lines)]`;
  }

  if (rawEnd < rawStart) {
    return `=== ${relPath}:${rawStart}-${rawEnd} ===\n[invalid range: end (${rawEnd}) is less than start (${rawStart})]`;
  }

  const start = Math.max(1, rawStart);
  if (start > totalLines) {
    return `=== ${relPath}:${rawStart}-${rawEnd} (of ${totalLines} lines) ===\n[out of bounds: requested start line ${start} > total lines ${totalLines}]`;
  }

  const clampedEnd = Math.min(rawEnd, totalLines);
  const clampedNote = rawEnd > totalLines || rawStart < 1
    ? ` (clamped to ${start}-${clampedEnd} of ${totalLines})`
    : ` (of ${totalLines} lines)`;
  const width = String(clampedEnd).length;

  const formattedLines: string[] = [];
  for (let ln = start; ln <= clampedEnd; ln++) {
    const num = String(ln).padStart(width, ' ');
    formattedLines.push(`${num} | ${lines[ln - 1] ?? ''}`);
  }

  return `=== ${relPath}:${start}-${clampedEnd}${clampedNote} ===\n${formattedLines.join('\n')}`;
}

export const readRangesTool: McpToolDefinition = {
  name: 'read_ranges',
  description:
    'Read targeted 1-based line ranges across multiple files using structured `files` or shorthand `specs` ("path:1-20,50-80").',
  inputSchema: {
    type: 'object',
    properties: {
      cwd: { type: 'string', description: 'Optional workspace-relative or workspace-contained directory' },
      files: {
        type: 'array',
        maxItems: MAX_FILE_REQUESTS,
        items: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            ranges: {
              type: 'array',
              minItems: 1,
              maxItems: MAX_RANGES_PER_FILE,
              items: {
                type: 'array',
                minItems: 2,
                maxItems: 2,
                items: { type: 'number' },
              },
            },
          },
          required: ['path', 'ranges'],
          additionalProperties: false,
        },
      },
      specs: {
        type: 'array',
        maxItems: MAX_FILE_REQUESTS,
        items: { type: 'string' },
        description: 'Shorthand specs such as "src/a.ts:1-20,50-80"',
      },
      maxChars: { type: 'number', description: 'Optional character budget (200..32000, default 8000)' },
    },
    additionalProperties: false,
  },

  async handler(args: Record<string, unknown>, defaultCwd: string): Promise<ToolCallResult> {
    const requestedCwd = args.cwd === undefined ? '.' : args.cwd;
    if (typeof requestedCwd !== 'string' || requestedCwd.trim().length === 0) {
      return { content: [{ type: 'text', text: 'Invalid cwd: must be a non-empty string' }], isError: true };
    }

    const safeCwd = resolveSafePath(defaultCwd, requestedCwd);
    if (!safeCwd.ok) {
      return { content: [{ type: 'text', text: safeCwd.error }], isError: true };
    }
    const targetCwd = safeCwd.resolved;

    const normalized = normalizeRequests(args);
    if (!normalized.ok) {
      return { content: [{ type: 'text', text: normalized.error }], isError: true };
    }

    let hasSafetyError = false;
    const blocks: string[] = [];

    for (const req of normalized.requests) {
      const safePath = resolveSafePath(targetCwd, req.path);
      if (!safePath.ok) {
        hasSafetyError = true;
        blocks.push(`=== ${req.path} ===\n[error] ${safePath.error}`);
        continue;
      }

      const absPath = safePath.resolved;
      const relPath = safePath.relative;

      if (!fs.existsSync(absPath)) {
        blocks.push(`=== ${relPath} ===\n[error] File not found`);
        continue;
      }

      const stat = fs.statSync(absPath);
      if (!stat.isFile()) {
        blocks.push(`=== ${relPath} ===\n[error] Not a regular file`);
        continue;
      }

      if (stat.size > MAX_READ_FILE_BYTES) {
        blocks.push(`=== ${relPath} ===\n[error] File exceeds ${MAX_READ_FILE_BYTES} bytes`);
        continue;
      }

      const buf = fs.readFileSync(absPath);
      if (isBinaryBuffer(buf)) {
        blocks.push(`=== ${relPath} ===\n[binary file skipped (${stat.size} bytes)]`);
        continue;
      }

      const text = buf.toString('utf8');
      const lines = buf.length === 0 ? [] : text.split(/\r?\n/);

      for (const [start, end] of req.ranges) {
        blocks.push(formatRangeBlock(relPath, lines, start, end));
      }
    }

    const maxChars = clampMaxChars(typeof args.maxChars === 'number' ? args.maxChars : undefined);
    const capped = capOutput(blocks.join('\n\n'), maxChars);
    return {
      content: [{ type: 'text', text: capped.text }],
      ...(hasSafetyError ? { isError: true } : {}),
    };
  },
};
