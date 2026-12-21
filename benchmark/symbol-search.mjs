import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { performance } from 'node:perf_hooks';

// Run: node benchmark/symbol-search.mjs --a <bundle> --b <bundle> --c <bundle>
// Bundles are prebuilt stdio entry points; this runner never builds or calls a paid API.
const args = process.argv.slice(2);
const bundles = {};
for (let i = 0; i < args.length; i += 2) {
  const key = args[i];
  if (!['--a', '--b', '--c'].includes(key) || !args[i + 1] || bundles[key]) {
    throw new Error('Usage: node benchmark/symbol-search.mjs --a <bundle> --b <bundle> --c <bundle>');
  }
  bundles[key] = path.resolve(args[i + 1]);
}
if (!bundles['--a'] || !bundles['--b'] || !bundles['--c']) {
  throw new Error('All three bundle paths are required: --a, --b and --c');
}

const root = mkdtempSync(path.join(os.tmpdir(), 'turnless-symbol-search-'));
const targets = [];
function createFixture(file, definitions) {
  const lines = Array.from({ length: 215 }, (_, i) => `// fixture padding ${i + 1}`);
  for (const definition of definitions) {
    const start = lines.length + 1;
    lines.push(...definition.lines);
    const end = lines.length;
    const isMethod = definition.name.includes('.');
    targets.push({ ...definition, file, start: start + Number(isMethod), end: end - Number(isMethod), matchLines: definition.lines.flatMap((line, index) => line.includes(definition.pattern) ? [start + index] : []) });
    lines.push('');
  }
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), `${lines.join('\n')}\n`);
}
createFixture('src/large.ts', [
  // Regex literal with escaped slash exposes the cbb4100 brace-scope bug in Arm A while B and C isolate it cleanly.
  { name: 'normalizePrefix', pattern: 'PREFIX_MARKER', expected: 'return value.replace(/^\\.\\//, "");', lines: ['export function normalizePrefix(value: string): { ok: boolean } {', '  const tag = "PREFIX_MARKER";', '  const stripped = value.replace(/^\\.\\//, "");', '  return { ok: Boolean(tag && stripped) };', '}'] },
  { name: 'collectInvoices', pattern: 'INVOICE_MARKER', expected: 'return "invoice-body";', lines: ['export function collectInvoices() {', '  const first = "INVOICE_MARKER";', '  const second = "INVOICE_MARKER";', '  return "invoice-body";', '}'] },
  { name: 'reconcileInvoices', pattern: 'INVOICE_MARKER', expected: 'return "reconcile-body";', lines: ['export function reconcileInvoices() {', '  const marker = "INVOICE_MARKER";', '  return "reconcile-body";', '}'] },
  { name: 'Alpha.execute', pattern: 'DUPLICATE_MARKER', expected: 'return "alpha-body";', lines: ['export class Alpha {', '  execute() {', '    const marker = "DUPLICATE_MARKER";', '    return "alpha-body";', '  }', '}'] },
  { name: 'Beta.execute', pattern: 'DUPLICATE_MARKER', expected: 'return "beta-body";', lines: ['export class Beta {', '  execute() {', '    const marker = "DUPLICATE_MARKER";', '    return "beta-body";', '  }', '}'] },
]);
createFixture('src/other.ts', [
  { name: 'execute', pattern: 'DUPLICATE_MARKER', expected: 'return "other-body";', lines: ['export function execute() {', '  const marker = "DUPLICATE_MARKER";', '  return "other-body";', '}'] },
]);
const tasks = [
  { id: 'repeated-matches', pattern: 'INVOICE_MARKER', read: true },
  { id: 'duplicate-names', pattern: 'DUPLICATE_MARKER', read: true },
  { id: 'search-only', pattern: 'MARKER', read: false },
];

class Server {
  constructor(bundle) {
    this.child = spawn(process.execPath, [bundle, '--stdio', '--cwd', root], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
    this.closed = new Promise((resolve) => this.child.once('close', resolve));
    this.pending = new Map();
    this.nextId = 1;
    this.stderr = '';
    this.child.stderr.on('data', (chunk) => { this.stderr += chunk.toString(); });
    readline.createInterface({ input: this.child.stdout }).on('line', (line) => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timeout);
      pending.resolve(message);
    });
    const fail = (error) => {
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timeout);
        pending.reject(error);
      }
      this.pending.clear();
    };
    this.child.on('error', fail);
    this.child.on('exit', (code) => fail(new Error(`Server exited (${code}): ${this.stderr}`)));
  }
  request(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { this.pending.delete(id); reject(new Error(`Timeout: ${method}`)); }, 15000);
      this.pending.set(id, { resolve, reject, timeout });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`, (error) => {
        if (!error) return;
        clearTimeout(timeout);
        this.pending.delete(id);
        reject(error);
      });
    });
  }
  async initialize() {
    const response = await this.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'symbol-search-benchmark', version: '1' } });
    if (response.error) throw new Error(JSON.stringify(response.error));
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  }
  async close() {
    this.child.stdin.end();
    this.child.kill();
    await this.closed;
  }
}

function textOf(response) {
  if (response.error) return JSON.stringify(response.error);
  return (response.result?.content ?? []).map((item) => item.text ?? JSON.stringify(item)).join('\n');
}
function rangesIn(text, file) {
  const escaped = file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const matches = text.matchAll(new RegExp(`${escaped}:(\\d+)-(\\d+)`, 'g'));
  return [...matches].map((match) => ({ file, start: Number(match[1]), end: Number(match[2]) }));
}
function searchMatches(text, pattern) {
  return [...text.matchAll(/^(.+?):(\d+):(.*)$/gm)]
    .filter((match) => match[3].includes(pattern))
    .map((match) => ({ file: match[1], line: Number(match[2]) }));
}
function symbolRanges(text) {
  return [...text.matchAll(/^([^\s:]+):(\d+)-(\d+)\s+.+$/gm)]
    .map((match) => ({ file: match[1], start: Number(match[2]), end: Number(match[3]) }));
}
function outlineRanges(text) {
  return text.split(/(?=^=== )/m).flatMap((section) => {
    const header = /^=== (.+?) \(\d+ lines, .+?\) ===/m.exec(section);
    if (!header) return [];
    return [...section.matchAll(/^\s*(?:function|method|func|fn|def)\s+.+?\s+\[(\d+)-(\d+)\]$/gm)]
      .map((match) => ({ file: header[1], start: Number(match[1]), end: Number(match[2]) }));
  });
}
function hasExpectedBodies(text, expected) {
  const blocks = text.split(/(?=^=== )/m);
  return expected.every((target) => blocks.some((block) => {
    const [range] = rangesIn(block.split('\n', 1)[0], target.file);
    return range && range.start === target.start && range.end === target.end && block.includes(target.expected)
      && expected.every((other) => other === target || !block.includes(other.expected));
  }));
}
function visibleFunctionNamesFromSearch(text) {
  return [...new Set(
    [...text.matchAll(/^.+?:\d+:\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/gm)]
      .map((match) => match[1]),
  )];
}
async function runTask(server, task, arm, mode) {
  const outputMode = arm === 'C' && mode === 'symbols' && task.read ? 'symbols' : 'content';
  const result = { task: task.id, arm, mode: outputMode, calls: 0, characters: 0, durationMs: 0, correct: false, readCalls: 0, errors: [] };
  const started = performance.now();
  async function call(name, parameters) {
    result.calls++;
    if (name === 'batch_read') result.readCalls++;
    try {
      const response = await server.request('tools/call', { name, arguments: { cwd: root, ...parameters } });
      const text = textOf(response);
      result.characters += text.length;
      if (response.error || response.result?.isError) result.errors.push(`${name}: ${text}`);
      return text;
    } catch (error) {
      const text = String(error);
      result.characters += text.length;
      result.errors.push(`${name}: ${text}`);
      return '';
    }
  }
  const expected = targets.filter((target) => task.read ? target.pattern === task.pattern : true);
  const search = await call('batch_search', { queries: [{ type: 'text', pattern: task.pattern, path: 'src', outputMode, maxResults: 100 }], maxChars: 32000 });
  if (!task.read) {
    result.correct = result.errors.length === 0 && expected.every((target) => target.matchLines.every((line) => search.includes(`${target.file}:${line}:`)));
  } else {
    let ranges;
    if (arm === 'C') {
      ranges = symbolRanges(search);
      if (!expected.every((target) => target.matchLines.every((line) => ranges.some((range) =>
        range.file === target.file && range.start <= line && line <= range.end)))) {
        result.errors.push('Symbol search did not cover every expected match');
      }
    } else {
      const matches = searchMatches(search, task.pattern);
      if (!expected.every((target) => target.matchLines.every((line) => matches.some((match) =>
        match.file === target.file && match.line === line)))) {
        result.errors.push('Content search did not return every expected match');
      }
      const files = [...new Set(matches.map((match) => match.file))];
      const visibleNames = visibleFunctionNamesFromSearch(search);
      if (files.length === 1 && visibleNames.length > 0 && visibleNames.length === matches.length) {
        const read = await call('batch_read', { files: [{ path: files[0], symbols: visibleNames }], maxChars: 32000 });
        result.correct = result.errors.length === 0 && hasExpectedBodies(read, expected);
        result.durationMs = Math.round(performance.now() - started);
        return result;
      }
      const outline = files.length ? await call('batch_outline', { paths: files, maxChars: 32000 }) : '';
      const candidates = outlineRanges(outline);
      ranges = matches.flatMap((match) => {
        const enclosing = candidates.filter((range) => range.file === match.file && range.start <= match.line && match.line <= range.end)
          .sort((a, b) => (a.end - a.start) - (b.end - b.start));
        return enclosing.length ? [enclosing[0]] : [];
      });
      if (matches.some((match) => !ranges.some((range) => range.file === match.file && range.start <= match.line && match.line <= range.end))) {
        result.errors.push('Outline did not resolve every search match');
      }
    }
    const reads = [...new Set(ranges.map((range) => `${range.file}:${range.start}-${range.end}`))];
    const read = reads.length ? await call('batch_read', { specs: reads, maxChars: 32000 }) : '';
    result.correct = result.errors.length === 0 && reads.length === expected.length && hasExpectedBodies(read, expected);
  }
  result.durationMs = Math.round(performance.now() - started);
  return result;
}

try {
  const results = [];
  for (const [arm, bundle] of [['A', bundles['--a']], ['B', bundles['--b']], ['C', bundles['--c']]]) {
    const server = new Server(bundle);
    try {
      await server.initialize();
      for (const task of tasks) results.push(await runTask(server, task, arm, arm === 'C' && task.read ? 'symbols' : 'content'));
      if (arm === 'C') {
        for (const task of tasks.filter((item) => item.read)) results.push(await runTask(server, task, arm, 'content'));
      }
    } finally { await server.close(); }
  }
  const total = (arm, mode, predicate, field) => results.filter((item) => item.arm === arm && item.mode === mode && predicate(item)).reduce((sum, item) => sum + item[field], 0);
  const readTask = (item) => item.task !== 'search-only';
  const searchOnlyTask = (item) => item.task === 'search-only';
  const aChars = total('A', 'content', readTask, 'characters');
  const bChars = total('B', 'content', readTask, 'characters');
  const cSymbolsChars = total('C', 'symbols', readTask, 'characters');
  const cContentChars = total('C', 'content', readTask, 'characters');
  const searchOnlyA = total('A', 'content', searchOnlyTask, 'characters');
  const searchOnlyB = total('B', 'content', searchOnlyTask, 'characters');
  const searchOnlyC = total('C', 'content', searchOnlyTask, 'characters');
  const cReads = results.filter((item) => item.arm === 'C' && item.mode === 'symbols' && readTask(item));
  const cResults = results.filter((item) => item.arm === 'C');
  const aCorrectReads = results.filter((item) => item.arm === 'A' && readTask(item) && item.correct).length;
  const bCorrectReads = results.filter((item) => item.arm === 'B' && readTask(item) && item.correct).length;
  const thresholds = {
    aExposedScopeBug: aCorrectReads < bCorrectReads,
    cCorrectAll: cResults.every((item) => item.correct),
    cOneReadEach: cResults.filter(readTask).every((item) => item.readCalls === 1),
    cFewerCharactersThanB: cSymbolsChars < bChars,
    cNotLessAccurateThanB: cReads.filter((item) => item.correct).length >= bCorrectReads,
  };
  const bundleIdentities = Object.fromEntries(['A', 'B', 'C'].map((arm) => {
    const file = bundles[`--${arm.toLowerCase()}`];
    return [arm, { path: file, sha256: createHash('sha256').update(readFileSync(file)).digest('hex') }];
  }));
  console.log(JSON.stringify({
    bundleIdentities,
    fixture: { files: 2, minimumLinesPerFile: 215, repeatedMatches: true, duplicateNames: true, scopeBugGuard: true },
    results,
    readGroupCharacters: { A: aChars, B: bChars, C_symbols: cSymbolsChars, C_content: cContentChars },
    searchOnlyCharacters: { A: searchOnlyA, B: searchOnlyB, C: searchOnlyC, overheadChars: searchOnlyC - searchOnlyB },
    durationMs: {
      readGroup: {
        A: total('A', 'content', readTask, 'durationMs'),
        B: total('B', 'content', readTask, 'durationMs'),
        C_symbols: total('C', 'symbols', readTask, 'durationMs'),
        C_content: total('C', 'content', readTask, 'durationMs'),
      },
      searchOnly: {
        A: total('A', 'content', searchOnlyTask, 'durationMs'),
        B: total('B', 'content', searchOnlyTask, 'durationMs'),
        C: total('C', 'content', searchOnlyTask, 'durationMs'),
      },
    },
    thresholds,
    paidApiMeasured: false,
  }, null, 2));
  if (Object.values(thresholds).some((passed) => !passed)) process.exitCode = 1;
} finally {
  rmSync(root, { recursive: true, force: true });
}
