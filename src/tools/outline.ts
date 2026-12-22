import fs from 'node:fs';
import path from 'node:path';
import { capOutput, clampMaxChars } from '../core/budget.js';
import { isBinaryBuffer } from '../core/fs-utils.js';
import { resolveRootCwd, resolveSafePath } from '../core/safety.js';
import type { McpToolDefinition, ToolCallResult, ToolHandlerContext } from '../mcp/server.js';

export interface OutlineEntry {
  kind: string;
  name: string;
  startLine: number;
  endLine: number;
  depth: number;
  /** Real last line of a class whose range was clamped to one shared line. */
  scopeEndLine?: number;
}

export interface ParsedOutline {
  lang: string;
  entries: OutlineEntry[];
}

export interface IndexedOutlineSymbol {
  entry: OutlineEntry;
  baseName: string;
  qualifiedName: string;
}

export function extractOutlineBaseName(rawName: string): string {
  // Strip Go receiver prefix like `(r *Router) Serve(...)`
  const withoutReceiver = rawName.replace(/^\([^)]*\)\s+/, '');
  // Strip trailing parameter signature `(a, b)` or `(...)` and generic `<T>`
  const parenIdx = withoutReceiver.indexOf('(');
  const noParams = parenIdx > 0 ? withoutReceiver.slice(0, parenIdx) : withoutReceiver;
  const genericIdx = noParams.indexOf('<');
  const noGenerics = genericIdx > 0 ? noParams.slice(0, genericIdx) : noParams;
  return noGenerics.trim();
}

/**
 * Qualify every outline entry (including internal `anonymous`/`ambiguous` barriers) with its
 * parent scope chain so `batch_search` and `batch_read` share one naming rule.
 */
export function qualifyOutlineEntries(entries: OutlineEntry[]): IndexedOutlineSymbol[] {
  const stack: Array<{ depth: number; name: string; endLine: number }> = [];
  const qualified: IndexedOutlineSymbol[] = [];

  for (const entry of entries) {
    while (
      stack.length > 0
      && (stack[stack.length - 1]!.depth >= entry.depth || stack[stack.length - 1]!.endLine < entry.startLine)
    ) {
      stack.pop();
    }
    const parent = stack[stack.length - 1];
    if (entry.kind === 'anonymous' || (entry.kind === 'ambiguous' && !entry.name)) {
      qualified.push({ entry, baseName: '', qualifiedName: '' });
      stack.push({ depth: entry.depth, name: parent?.name ?? '', endLine: entry.scopeEndLine ?? entry.endLine });
      continue;
    }
    const baseName = extractOutlineBaseName(entry.name);
    const qualifiedName = parent?.name ? `${parent.name}.${baseName}` : baseName;
    qualified.push({ entry, baseName, qualifiedName });
    stack.push({ depth: entry.depth, name: qualifiedName, endLine: entry.scopeEndLine ?? entry.endLine });
  }
  return qualified;
}

export function indexOutlineEntries(entries: OutlineEntry[]): IndexedOutlineSymbol[] {
  return qualifyOutlineEntries(entries).filter(
    (item) => item.entry.kind !== 'anonymous' && !(item.entry.kind === 'ambiguous' && !item.baseName),
  );
}

const MAX_PATHS = 40;
const MAX_OUTLINE_FILE_BYTES = 4 * 1024 * 1024;

interface BraceScanOptions {
  hashComments?: boolean;
  backtickStrings?: boolean;
  expectParenHeader?: boolean;
  isArrowFunction?: boolean;
  startCol?: number;
}

const TYPE_PREFIX_TOKENS = new Set([':', '|', '&', '<', ',', '[', '(', '?']);

function endsWithClosingAngle(maskedLine: string, typeOnly = false): boolean {
  const trimmed = maskedLine.trimEnd();
  if (!trimmed.endsWith('>') || trimmed.endsWith('=>')) return false;
  if (typeOnly) return true;
  if (trimmed.endsWith('/>') || /<\/[A-Za-z0-9_$.:-]*>$/.test(trimmed)) return true;
  if (/^>+$/.test(trimmed.trim())) return true;

  let depth = 0;
  for (let i = trimmed.length - 1; i >= 0; i--) {
    const ch = trimmed[i]!;
    if (ch === '>' && i > 0 && trimmed[i - 1] === '=') {
      i--;
      continue;
    }
    if (ch === '>') {
      depth++;
      continue;
    }
    if (ch === '<' && depth > 0) {
      depth--;
      if (depth === 0) {
        const prev = i > 0 ? trimmed[i - 1]! : '';
        const next = trimmed[i + 1] ?? '';
        const before = trimmed.slice(0, i).trimEnd();
        const isGeneric = /[A-Za-z0-9_$)\]]/.test(prev)
          || /(?:[=:,<(&|]|\b(?:as|return|extends|implements|satisfies))$/.test(before);
        const isJsxTag = /[A-Za-z_$/]/.test(next) && (i === 0 || !/[A-Za-z0-9_$)\]]/.test(prev));
        return isGeneric || isJsxTag;
      }
    }
  }
  return false;
}

function lineRequiresContinuation(maskedLine: string, nextMaskedLine: string, typeOnly = false): boolean {
  const continuesTail =
    /(?:(?<![+-])[+\-]|[*/%&|^=<>.,:([{?]|\b(?:in|instanceof|as|satisfies))\s*$/.test(maskedLine)
    && !/(?:\+\+|--)\s*$/.test(maskedLine)
    && !endsWithClosingAngle(maskedLine, typeOnly);
  const continuesNext =
    nextMaskedLine.length > 0
    && /^(?:(?![+-]{2})[+\-]|[*/%&|^=<>.,:?]|\b(?:in|instanceof)\b)/.test(nextMaskedLine);
  return continuesTail || continuesNext;
}

// ---------------------------------------------------------------------------
// TS/JS structural parser: a stateless tokenizer plus a recursive-descent scan.
// It never evaluates code; it only finds declaration/callback boundaries so
// `batch_outline`, `batch_read` symbols and `batch_search` symbols agree.
// ---------------------------------------------------------------------------

type TokKind = 'id' | 'num' | 'str' | 'tpl' | 'tplHead' | 'tplMid' | 'tplTail' | 're' | 'jsx' | 'jsxEnd' | 'p';

interface Tok {
  k: TokKind;
  /** Source text for identifiers and punctuators; empty for literals. */
  v: string;
  line: number;
  endLine: number;
  start: number;
  end: number;
  /** A line break separates this token from the previous one. */
  nl: boolean;
  /** Partner bracket, `jsxEnd` of a `jsx` token, or next template part; -1 when unpaired. */
  match: number;
}

interface OpenBrackets {
  '(': number;
  '[': number;
  '{': number;
}

/** One open construct of the tokenizer: a bracket, a `${` substitution or a JSX element. */
interface Frame {
  kind: 'bracket' | 'template' | 'jsx';
  /** Index of the opening token; -1 for a JSX element nested in another one. */
  idx: number;
  opener: string;
  /** `(` of an `if`/`while`/`for`/`with` head, after which an expression starts. */
  control: boolean;
  /** Bracket counts of the region around a template or JSX frame. */
  outer: OpenBrackets;
  tagName: string;
  inChildren: boolean;
  angleDepth: number;
  /** Last significant character code of the opening tag. */
  lastCode: number;
}

interface Rec {
  idx: number;
  entry: OutlineEntry;
  startPos: number;
  endPos: number;
  parent: number;
  /** Last line of the header: the `{` opening the body, or `=>` for a concise arrow. */
  headEndLine: number;
  drop: boolean;
}

interface ArrowHeader {
  startIdx: number;
  paramOpen: number;
  paramClose: number;
  arrowIdx: number;
  hasReturnType: boolean;
}

interface Parser {
  text: string;
  toks: Tok[];
  recs: Rec[];
  scopes: number[];
  /** `<` token index to the index after its `>`, or -1 when it is not a type list. */
  angleEnds: Map<number, number>;
  arrowHeaders: Map<number, ArrowHeader | null>;
  /** Range already known to hold no body, so malformed headers are not searched again. */
  bodyless: { end: number; stop: number };
  /** Minimum `?`−`:` balance drop from a token to the end of its bracket segment (< 0 means a trailing `:`). */
  ternaryDrops: Map<number, number>;
}

interface InitContext {
  name: string | null;
  startIdx: number;
  nameIdx: number;
  kind: 'function' | 'method';
  constKind: string | null;
}

interface ExprOptions {
  stopComma?: boolean;
  /** Class `extends` clause: `<` always opens type arguments and `{` always opens the class body. */
  heritage?: boolean;
}

const JSX_EXTENSIONS = new Set(['.tsx', '.jsx', '.js', '.mjs', '.cjs']);
const REGEX_PREFIX_KEYWORDS = new Set([
  'return', 'throw', 'case', 'yield', 'await', 'else', 'do', 'default',
  'typeof', 'void', 'delete', 'in', 'instanceof', 'of', 'new',
]);
const OPERATOR_KEYWORDS = new Set([
  'return', 'throw', 'case', 'yield', 'await', 'else', 'do',
  'typeof', 'void', 'delete', 'in', 'instanceof', 'of', 'new',
  'extends', 'as', 'satisfies', 'keyof',
]);
const RESTRICTED_KEYWORDS = new Set(['return', 'break', 'continue', 'throw', 'yield']);
const CONTROL_PAREN_KEYWORDS = new Set(['if', 'while', 'for', 'with']);
const HEADER_STOP_KEYWORDS = new Set([
  'class', 'interface', 'enum', 'function', 'const', 'let', 'var', 'export', 'import', 'return',
]);
const PUNCT3 = new Set(['===', '!==', '**=', '...', '&&=', '||=', '??=', '<<=']);
const PUNCT2 = new Set([
  '=>', '==', '!=', '&&', '||', '??', '?.', '**', '++', '--', '<<', '<=',
  '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=',
]);
const CONTINUATION_PUNCT = new Set([
  '.', '?.', ',', '=', '=>', '?', ':', '*', '/', '%', '&', '|', '^', '**', '==', '!=', '===', '!==',
  '&&', '||', '??', '<', '>', '<=', '<<', '<<=', '+', '-', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=',
  '&&=', '||=', '??=', '**=', '(', '[',
]);
const TYPE_PREFIX_OPS = new Set(['keyof', 'unique', 'readonly', 'infer', 'asserts', 'typeof']);
const ANGLE_ALLOWED_PUNCT = new Set([',', '|', '&', '?', ':', '.', '=', '=>', '...', '-', '+', '*']);
const PARAM_MODIFIERS = new Set(['public', 'private', 'protected', 'readonly', 'override']);
const MEMBER_MODIFIERS = new Set([
  'public', 'private', 'protected', 'static', 'readonly', 'override', 'abstract', 'declare', 'accessor', 'async', 'get', 'set',
]);
const MULTILINE_MEMBER_MODIFIERS = new Set(['static', 'get', 'set']);
const BLOCK_ONLY_KEYWORDS = new Set([
  'return', 'throw', 'const', 'let', 'var', 'function', 'class', 'try', 'do', 'break', 'continue', 'debugger',
]);
const MEMBER_NAME_FOLLOWERS = new Set(['(', '<', '=', ':', ';', '?', '!', ',', '}']);
const MAX_TYPE_DEPTH = 64;

function isUnicodeSpace(code: number): boolean {
  return code === 0xa0 || code === 0xfeff || code === 0x2028 || code === 0x2029;
}

function isIdentStart(code: number): boolean {
  return (code >= 97 && code <= 122) || (code >= 65 && code <= 90) || code === 95 || code === 36
    || (code >= 128 && !isUnicodeSpace(code));
}

function isDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isIdentPart(code: number): boolean {
  return isIdentStart(code) || isDigit(code);
}

function isTagNamePart(code: number): boolean {
  return isIdentPart(code) || code === 45 || code === 46 || code === 58;
}

function skipSpacesAndComments(text: string, from: number): number {
  let i = from;
  while (i < text.length) {
    const c = text.charCodeAt(i);
    if (c === 32 || c === 9 || c === 10 || c === 13 || isUnicodeSpace(c)) {
      i++;
      continue;
    }
    if (c === 47 && text.charCodeAt(i + 1) === 47) {
      i += 2;
      while (i < text.length && text.charCodeAt(i) !== 10) i++;
      continue;
    }
    if (c === 47 && text.charCodeAt(i + 1) === 42) {
      i += 2;
      while (i < text.length && !(text.charCodeAt(i) === 42 && text.charCodeAt(i + 1) === 47)) i++;
      i = Math.min(text.length, i + 2);
      continue;
    }
    break;
  }
  return i;
}

/** Decide from the tag name and what follows it whether `<` at an expression start opens JSX. */
function opensJsxElement(text: string, at: number, closingTags: Set<string>): boolean {
  const nameStart = at + 1;
  if (text.charCodeAt(nameStart) === 62) return true;
  if (!isIdentStart(text.charCodeAt(nameStart))) return false;
  let nameEnd = nameStart;
  while (nameEnd < text.length && isTagNamePart(text.charCodeAt(nameEnd))) nameEnd++;
  const name = text.slice(nameStart, nameEnd);
  const next = skipSpacesAndComments(text, nameEnd);
  const c = text.charCodeAt(next);
  if (c === 62) return closingTags.has(name);
  if (c === 123 || c === 47 || c === 60) return true;
  if (!isIdentStart(c)) return false;
  if (name === 'const') return false;
  if (!text.startsWith('extends', next) || isTagNamePart(text.charCodeAt(next + 7))) return true;
  const afterExtends = text.charCodeAt(skipSpacesAndComments(text, next + 7));
  return afterExtends === 61 || afterExtends === 62 || afterExtends === 47;
}

function newOpenBrackets(): OpenBrackets {
  return { '(': 0, '[': 0, '{': 0 };
}

function tokenizeTsJs(text: string, jsxEnabled: boolean): Tok[] {
  const toks: Tok[] = [];
  const n = text.length;
  const frames: Frame[] = [];
  const closingTags = new Set<string>();
  if (jsxEnabled) {
    for (const tag of text.matchAll(/<\/\s*(?:([^\s<>/{}]+)\s*)?>/g)) closingTags.add(tag[1] ?? '');
  }
  let openBrackets = newOpenBrackets();
  let i = 0;
  let line = 1;
  let nl = false;
  /** The previous token ends an operand, so `/` and `<` are operators. */
  let afterOperand = false;
  let regexBlockedUntil = 0;
  /** Active depth of silent template-type substitutions inside JSX `<...>` type arguments. */
  let silentDepth = 0;

  const push = (k: TokKind, v: string, start: number, startLine: number): number => {
    if (silentDepth > 0) return -1;
    toks.push({ k, v, line: startLine, endLine: line, start, end: i, nl, match: -1 });
    nl = false;
    return toks.length - 1;
  };

  const pushFrame = (kind: Frame['kind'], idx: number, opener: string, control: boolean, tagName: string): void => {
    frames.push({
      kind, idx, opener, control, outer: openBrackets, tagName, inChildren: false, angleDepth: 0, lastCode: 0,
    });
    if (kind !== 'bracket') openBrackets = newOpenBrackets();
  };

  const pair = (openIdx: number, closeIdx: number): void => {
    if (openIdx >= 0 && closeIdx >= 0) toks[openIdx]!.match = closeIdx;
  };

  const skipComment = (): boolean => {
    if (text.charCodeAt(i) !== 47) return false;
    const second = text.charCodeAt(i + 1);
    if (second === 47) {
      while (i < n && text.charCodeAt(i) !== 10) i++;
      return true;
    }
    if (second !== 42) return false;
    i += 2;
    while (i < n && !(text.charCodeAt(i) === 42 && text.charCodeAt(i + 1) === 47)) {
      if (text.charCodeAt(i) === 10) {
        line++;
        nl = true;
      }
      i++;
    }
    i = Math.min(n, i + 2);
    return true;
  };

  /** Advance past template text; true when it stopped at a `${` substitution. */
  const readTemplateText = (): boolean => {
    while (i < n) {
      const c = text.charCodeAt(i);
      if (c === 92) {
        if (text.charCodeAt(i + 1) === 10) line++;
        i = Math.min(n, i + 2);
        continue;
      }
      if (c === 10) line++;
      if (c === 96) {
        i++;
        return false;
      }
      if (c === 36 && text.charCodeAt(i + 1) === 123) {
        i += 2;
        return true;
      }
      i++;
    }
    return false;
  };

  const readString = (quote: number): void => {
    i++;
    while (i < n) {
      const c = text.charCodeAt(i);
      if (c === 92) {
        const isCrLf = text.charCodeAt(i + 1) === 13 && text.charCodeAt(i + 2) === 10;
        if (isCrLf || text.charCodeAt(i + 1) === 10) line++;
        i = Math.min(n, i + (isCrLf ? 3 : 2));
        continue;
      }
      if (c === 10) return;
      i++;
      if (c === quote) return;
    }
  };

  const readRegex = (): boolean => {
    if (i < regexBlockedUntil) return false;
    let j = i + 1;
    let inClass = false;
    while (j < n) {
      const c = text.charCodeAt(j);
      if (c === 10 || c === 13) break;
      if (c === 92) {
        const escaped = text.charCodeAt(j + 1);
        if (escaped === 10 || escaped === 13) break;
        j += 2;
        continue;
      }
      if (c === 91) inClass = true;
      else if (c === 93) inClass = false;
      else if (c === 47 && !inClass) {
        j++;
        while (j < n && isIdentPart(text.charCodeAt(j))) j++;
        i = j;
        return true;
      }
      j++;
    }
    // One failed attempt reads the whole line, so later slashes on it are plain operators.
    regexBlockedUntil = j;
    return false;
  };

  const readNumber = (): void => {
    const isHex = text.charCodeAt(i) === 48 && (text.charCodeAt(i + 1) | 32) === 120;
    i++;
    while (i < n) {
      const c = text.charCodeAt(i);
      const isExponentSign = !isHex && (c === 43 || c === 45) && (text.charCodeAt(i - 1) | 32) === 101;
      if (!isIdentPart(c) && c !== 46 && !isExponentSign) return;
      i++;
    }
  };

  const openBracket = (ch: '(' | '[' | '{', control: boolean): void => {
    const start = i;
    i++;
    pushFrame('bracket', push('p', ch, start, line), ch, control, '');
    openBrackets[ch]++;
    afterOperand = false;
  };

  const closeBracket = (ch: string): void => {
    const opener = ch === ')' ? '(' : ch === ']' ? '[' : '{';
    const start = i;
    i++;
    const idx = push('p', ch, start, line);
    afterOperand = ch !== '}';
    if (openBrackets[opener] === 0) return;
    let frame = frames.pop()!;
    while (frame.opener !== opener) {
      openBrackets[frame.opener as keyof OpenBrackets]--;
      frame = frames.pop()!;
    }
    openBrackets[opener]--;
    pair(frame.idx, idx);
    if (frame.control) afterOperand = false;
  };

  const pushSilentTemplate = (): void => {
    pushFrame('template', -1, '', false, '');
    silentDepth++;
    afterOperand = false;
  };

  const startTemplatePart = (k: 'tplHead' | 'tplMid', start: number, startLine: number): number => {
    if (silentDepth > 0) {
      pushSilentTemplate();
      return -1;
    }
    const idx = push(k, '', start, startLine);
    pushFrame('template', idx, '', false, '');
    afterOperand = false;
    return idx;
  };

  const continueTemplate = (frame: Frame): void => {
    const start = i;
    const startLine = line;
    const silent = frame.idx < 0;
    frames.pop();
    openBrackets = frame.outer;
    if (silent) silentDepth--;
    i++;
    if (readTemplateText()) {
      if (silent) pushSilentTemplate();
      else pair(frame.idx, startTemplatePart('tplMid', start, startLine));
      return;
    }
    if (!silent) {
      pair(frame.idx, push('tplTail', '', start, startLine));
      afterOperand = true;
    }
  };

  const startElement = (isRoot: boolean): void => {
    const start = i;
    i++;
    const nameStart = i;
    while (i < n && isTagNamePart(text.charCodeAt(i))) i++;
    const tagName = text.slice(nameStart, i);
    pushFrame('jsx', isRoot ? push('jsx', '', start, line) : -1, '', false, tagName);
  };

  const finishElement = (frame: Frame): void => {
    frames.pop();
    openBrackets = frame.outer;
    if (frame.idx < 0) return;
    pair(frame.idx, push('jsxEnd', '', i - 1, line));
    afterOperand = true;
  };

  const readOpeningTag = (frame: Frame, c: number): void => {
    if (c === 34 || c === 39) {
      if (frame.angleDepth > 0) {
        // Inside `<...>` type arguments, string literals follow normal JS/TS escape rules.
        readString(c);
      } else {
        // Attribute strings are raw: they may span lines and have no escapes.
        i++;
        while (i < n && text.charCodeAt(i) !== c) {
          if (text.charCodeAt(i) === 10) line++;
          i++;
        }
        i = Math.min(n, i + 1);
      }
      frame.lastCode = c;
      return;
    }
    if (c === 96 && frame.angleDepth > 0) {
      // Reuse the tokenizer's template path so nested templates, strings and comments balance `{}` and `>`.
      i++;
      if (readTemplateText()) pushSilentTemplate();
      frame.lastCode = c;
      return;
    }
    if (skipComment()) return;
    if (c === 60) {
      if (frame.angleDepth === 0 && frame.lastCode === 61) {
        frame.lastCode = c;
        startElement(false);
        return;
      }
      frame.angleDepth++;
    } else if (c === 62 && frame.angleDepth > 0) {
      if (frame.lastCode !== 61) frame.angleDepth--;
    } else if (c === 62) {
      i++;
      if (frame.lastCode !== 47 && closingTags.has(frame.tagName)) frame.inChildren = true;
      else finishElement(frame);
      return;
    } else if (c === 123 && frame.angleDepth === 0) {
      frame.lastCode = c;
      openBracket('{', false);
      return;
    }
    if (c !== 32 && c !== 9 && c !== 13) frame.lastCode = c;
    i++;
  };

  const readChildren = (frame: Frame, c: number): void => {
    if (c === 123) {
      openBracket('{', false);
      return;
    }
    if (c !== 60) {
      i++;
      return;
    }
    const next = text.charCodeAt(i + 1);
    if (next === 47) {
      while (i < n && text.charCodeAt(i) !== 62) {
        if (text.charCodeAt(i) === 10) line++;
        i++;
      }
      i = Math.min(n, i + 1);
      finishElement(frame);
      return;
    }
    if (next === 62 || isIdentStart(next)) startElement(false);
    else i++;
  };

  const readPunctuator = (): void => {
    const start = i;
    let punct = text[i]!;
    const three = text.slice(i, i + 3);
    const two = text.slice(i, i + 2);
    if (PUNCT3.has(three)) punct = three;
    else if (PUNCT2.has(two) && !(two === '?.' && isDigit(text.charCodeAt(i + 2)))) punct = two;
    // `!`, `++` and `--` right after an operand are postfix and leave it an operand.
    const isPostfix = (punct === '!' || punct === '++' || punct === '--') && afterOperand && !nl;
    i += punct.length;
    push('p', punct, start, line);
    afterOperand = isPostfix;
  };

  const readCode = (c: number): void => {
    const start = i;
    const startLine = line;
    const prev = silentDepth === 0 ? toks[toks.length - 1] : undefined;

    if (isIdentStart(c) || (c === 35 && isIdentStart(text.charCodeAt(i + 1)))) {
      i++;
      while (i < n && isIdentPart(text.charCodeAt(i))) i++;
      const v = text.slice(start, i);
      push('id', v, start, startLine);
      const isMemberName = prev !== undefined && (prev.v === '.' || prev.v === '?.');
      afterOperand = isMemberName || !REGEX_PREFIX_KEYWORDS.has(v);
      return;
    }
    if (isDigit(c) || (c === 46 && isDigit(text.charCodeAt(i + 1)))) {
      readNumber();
      push('num', '', start, startLine);
      afterOperand = true;
      return;
    }
    if (c === 34 || c === 39) {
      readString(c);
      push('str', '', start, startLine);
      afterOperand = true;
      return;
    }
    if (c === 96) {
      i++;
      if (readTemplateText()) {
        startTemplatePart('tplHead', start, startLine);
        return;
      }
      push('tpl', '', start, startLine);
      afterOperand = true;
      return;
    }
    if (c === 47 && !afterOperand && readRegex()) {
      push('re', '', start, startLine);
      afterOperand = true;
      return;
    }
    if (c === 60 && jsxEnabled && silentDepth === 0 && !afterOperand && opensJsxElement(text, i, closingTags)) {
      startElement(true);
      return;
    }
    const ch = text[i]!;
    if (ch === '(' || ch === '[' || ch === '{') {
      openBracket(ch, ch === '(' && silentDepth === 0 && isControlHead(toks));
      return;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      const frame = frames[frames.length - 1];
      if (ch === '}' && frame !== undefined && frame.kind === 'template') continueTemplate(frame);
      else closeBracket(ch);
      return;
    }
    readPunctuator();
  };

  if (text.charCodeAt(0) === 0xfeff) i = 1;
  if (text.startsWith('#!', i)) {
    while (i < n && text.charCodeAt(i) !== 10) i++;
  }

  while (i < n) {
    const c = text.charCodeAt(i);
    if (c === 10) {
      line++;
      nl = true;
      i++;
      continue;
    }
    const frame = frames[frames.length - 1];
    if (frame !== undefined && frame.kind === 'jsx') {
      if (frame.inChildren) readChildren(frame, c);
      else readOpeningTag(frame, c);
      continue;
    }
    if (c === 32 || c === 9 || c === 13 || isUnicodeSpace(c)) {
      i++;
      continue;
    }
    if (!skipComment()) readCode(c);
  }
  return toks;
}

/** True when a `(` pushed next would open an `if`/`while`/`for`/`with` head. */
function isControlHead(toks: Tok[]): boolean {
  const last = toks[toks.length - 1];
  const before = toks[toks.length - 2];
  if (last === undefined || last.k !== 'id') return false;
  if (before !== undefined && (before.v === '.' || before.v === '?.')) return false;
  return CONTROL_PAREN_KEYWORDS.has(last.v) || (last.v === 'await' && before !== undefined && before.v === 'for');
}

function isP(p: Parser, i: number, v: string): boolean {
  const t = p.toks[i];
  return t !== undefined && t.k === 'p' && t.v === v;
}

function isId(p: Parser, i: number, v: string): boolean {
  const t = p.toks[i];
  return t !== undefined && t.k === 'id' && t.v === v;
}

function isPairedOpen(p: Parser, i: number, v: string): boolean {
  return isP(p, i, v) && p.toks[i]!.match > i;
}

function openRec(p: Parser, kind: string, name: string, startTok: Tok): Rec {
  const rec: Rec = {
    idx: p.recs.length,
    entry: { kind, name, startLine: startTok.line, endLine: startTok.line, depth: p.scopes.length },
    startPos: startTok.start,
    endPos: startTok.end,
    parent: p.scopes[p.scopes.length - 1] ?? -1,
    headEndLine: startTok.line,
    drop: false,
  };
  p.recs.push(rec);
  return rec;
}

function closeRec(rec: Rec, lastTok: Tok): void {
  rec.entry.endLine = Math.max(rec.entry.startLine, lastTok.endLine);
  rec.endPos = lastTok.end;
}

/** Closing token index of the body `{...}` at this level (stepping past same-line object types), or -1 before `;`. */
function findUnreadableBodyEnd(p: Parser, from: number, end: number): number {
  if (p.bodyless.end === end && from < p.bodyless.stop) return -1;
  let bodyEnd = -1;
  let j = from;
  while (j < end) {
    const t = p.toks[j]!;
    if (t.k !== 'p') {
      j++;
      continue;
    }
    if (t.v === ';' || t.v === ')' || t.v === ']' || t.v === '}') break;
    if (t.v !== '(' && t.v !== '[' && t.v !== '{') {
      j++;
      continue;
    }
    if (t.match <= j) break;
    j = t.match + 1;
    if (t.v !== '{') continue;
    bodyEnd = t.match;
    if (j >= end || p.toks[j]!.line !== p.toks[bodyEnd]!.endLine) break;
  }
  if (bodyEnd < 0) p.bodyless = { end, stop: j };
  return bodyEnd;
}

/** Turn a definition whose header cannot be read into a barrier over its body; returns the next token index. */
function closeUnreadable(p: Parser, rec: Rec, from: number, end: number): number {
  const last = findUnreadableBodyEnd(p, from, end);
  if (last < 0) {
    rec.drop = true;
    return from + 1;
  }
  rec.entry.kind = 'anonymous';
  rec.entry.name = '';
  closeRec(rec, p.toks[last]!);
  return last + 1;
}

/** Parameter list as written when it sits on the name's line, else `(...)`. */
function makeSignature(p: Parser, afterName: number, end: number, nameLine: number): string {
  const openIdx = isP(p, afterName, '<') ? skipAngle(p, afterName, end) : afterName;
  if (!isPairedOpen(p, openIdx, '(')) return '(...)';
  const open = p.toks[openIdx]!;
  const close = p.toks[open.match]!;
  return open.line === nameLine && close.line === nameLine ? p.text.slice(open.start, close.end) : '(...)';
}

/** Skip a balanced `<...>` run (type arguments or parameters); -1 when the tokens cannot be a type list. */
function skipAngle(p: Parser, i: number, end: number): number {
  if (!isP(p, i, '<')) return -1;
  if (!p.angleEnds.has(i)) resolveAngles(p, i);
  const after = p.angleEnds.get(i)!;
  return after > end ? -1 : after;
}

/** Record the end of the `<` at `i` and of every other `<` met on the way, so no run is read twice. */
function resolveAngles(p: Parser, i: number): void {
  const { toks, angleEnds } = p;
  const open: number[] = [];
  let j = i;
  while (j < toks.length) {
    const t = toks[j]!;
    if (t.k === 'tplHead') {
      j = skipTemplateType(p, j);
      if (j < 0) break;
      continue;
    }
    if (t.k !== 'p') {
      if (t.k !== 'id' && t.k !== 'num' && t.k !== 'str' && t.k !== 'tpl') break;
    } else if (t.v === '<') {
      const known = angleEnds.get(j);
      if (known === -1) break;
      if (known !== undefined) {
        j = known;
        continue;
      }
      open.push(j);
    } else if (t.v === '>') {
      angleEnds.set(open.pop()!, j + 1);
      if (open.length === 0) return;
    } else if (t.v === '(' || t.v === '[' || t.v === '{') {
      if (t.match <= j) break;
      j = t.match;
    } else if (!ANGLE_ALLOWED_PUNCT.has(t.v)) break;
    j++;
  }
  for (const idx of open) angleEnds.set(idx, -1);
}

/** Skip type arguments used in an expression; every argument must read as a type. */
function skipTypeArguments(p: Parser, i: number, end: number): number {
  const after = skipAngle(p, i, end);
  if (after < 0) return -1;
  let j = i;
  do {
    j = skipType(p, j + 1, end);
  } while (j > 0 && isP(p, j, ','));
  if (j !== after - 1) return -1;
  const next = p.toks[after];
  if (next === undefined || after >= end || next.nl) return after;
  if (next.k === 'tpl' || next.k === 'tplHead') return after;
  if (next.k === 'id') return OPERATOR_KEYWORDS.has(next.v) ? after : -1;
  if (next.k !== 'p') return -1;
  return ['<', '>', '=', '+', '-', '[', '{', '!', '++', '--'].includes(next.v) ? -1 : after;
}

function skipTemplateType(p: Parser, i: number): number {
  let k = i;
  while (k >= 0 && p.toks[k]!.k !== 'tplTail' && p.toks[k]!.k !== 'tpl') k = p.toks[k]!.match;
  return k < 0 ? -1 : k + 1;
}

function skipTypePostfix(p: Parser, i: number): number {
  let j = i;
  while (isPairedOpen(p, j, '[') && !p.toks[j]!.nl) j = p.toks[j]!.match + 1;
  return j;
}

/** Tells the parameters of `(a: A) => B` from the parenthesized type in `(): (() => void) => {`. */
function opensParameterList(p: Parser, open: number): boolean {
  const first = open + 1;
  if (isP(p, first, ')') || isP(p, first, '...')) return true;
  const t = p.toks[first]!;
  const isPattern = isPairedOpen(p, first, '{') || isPairedOpen(p, first, '[');
  if (t.k !== 'id' && !isPattern) return false;
  const next = p.toks[isPattern ? t.match + 1 : first + 1]!;
  return next.k === 'p' && [':', ',', '?', '=', ')'].includes(next.v);
}

/** `(params) => Type`, starting at the `(`. */
function skipFunctionType(p: Parser, open: number, end: number, depth: number): number {
  if (!isPairedOpen(p, open, '(')) return -1;
  const arrow = p.toks[open]!.match + 1;
  return isP(p, arrow, '=>') ? skipType(p, arrow + 1, end, depth + 1) : -1;
}

function skipConstructorType(p: Parser, i: number, end: number, depth: number): number {
  return skipFunctionType(p, isP(p, i, '<') ? skipAngle(p, i, end) : i, end, depth);
}

function skipNamedType(p: Parser, i: number, end: number, depth: number): number {
  let j = i + 1;
  if (isId(p, i, 'import') && isPairedOpen(p, j, '(')) j = p.toks[j]!.match + 1;
  while (isP(p, j, '.') && p.toks[j + 1]?.k === 'id') j += 2;
  if (isP(p, j, '<')) {
    j = skipAngle(p, j, end);
    if (j < 0) return -1;
  }
  if (isId(p, j, 'is') && !p.toks[j]!.nl) return skipType(p, j + 1, end, depth + 1);
  return skipTypePostfix(p, j);
}

function isTypeBlock(p: Parser, open: number): boolean {
  const first = p.toks[open + 1];
  if (!first || open + 1 === p.toks[open]!.match) return true;
  if (first.k !== 'id' || !BLOCK_ONLY_KEYWORDS.has(first.v)) return true;
  const next = p.toks[open + 2];
  return next !== undefined && next.k === 'p' && [':', '?', '(', '<', ';', ',', '}'].includes(next.v);
}

function skipTypeUnit(p: Parser, i: number, end: number, depth: number): number {
  const t = p.toks[i];
  if (!t || i >= end || depth > MAX_TYPE_DEPTH) return -1;

  if (t.k === 'id') {
    if (t.v === 'abstract' && isId(p, i + 1, 'new')) return skipConstructorType(p, i + 2, end, depth);
    if (t.v === 'new') return skipConstructorType(p, i + 1, end, depth);
    const next = p.toks[i + 1];
    // TypeScript allows line breaks after every prefix type operator except `asserts`; `unique` only prefixes `symbol`.
    const startsNextDecl = next !== undefined && next.nl && next.k === 'id'
      && HEADER_STOP_KEYWORDS.has(next.v) && !(next.v === 'import' && isPairedOpen(p, i + 2, '('));
    const canPrefix = next !== undefined && !startsNextDecl
      && (t.v === 'asserts' ? !next.nl : (t.v !== 'unique' || isId(p, i + 1, 'symbol')));
    const isPrefix = TYPE_PREFIX_OPS.has(t.v) && i + 1 < end && canPrefix
      && (next.k !== 'p' || next.v === '(' || next.v === '[' || next.v === '{') && !isId(p, i + 1, 'is');
    return isPrefix ? skipTypeUnit(p, i + 1, end, depth + 1) : skipNamedType(p, i, end, depth);
  }
  if (t.k === 'num' || t.k === 'str') return skipTypePostfix(p, i + 1);
  if (t.k === 'tpl' || t.k === 'tplHead') {
    const after = skipTemplateType(p, i);
    return after < 0 ? -1 : skipTypePostfix(p, after);
  }
  if (t.k !== 'p') return -1;

  if (t.v === '-' || t.v === '+') return p.toks[i + 1]?.k === 'num' ? skipTypePostfix(p, i + 2) : -1;
  if (t.v === '<') return skipFunctionType(p, skipAngle(p, i, end), end, depth);
  if ((t.v !== '(' && t.v !== '[' && t.v !== '{') || t.match <= i) return -1;
  if (t.v === '{' && !isTypeBlock(p, i)) return -1;
  if (t.v === '(' && isP(p, t.match + 1, '=>') && opensParameterList(p, i)) return skipFunctionType(p, i, end, depth);
  // A parenthesized type must contain a type, so comparisons like `a < (fn(() => 1)) > b` are not read as type arguments.
  if (t.v === '(' && skipType(p, i + 1, t.match, depth + 1) !== t.match) return -1;
  return skipTypePostfix(p, t.match + 1);
}

/** Skip one TypeScript type starting at `i`; returns the index after it or -1 when it cannot be parsed. */
function skipType(p: Parser, i: number, end: number, depth = 0): number {
  if (depth > MAX_TYPE_DEPTH) return -1;
  let j = i;
  for (;;) {
    if (isP(p, j, '|') || isP(p, j, '&')) j++;
    j = skipTypeUnit(p, j, end, depth);
    if (j < 0 || j >= end) return j;
    if (isP(p, j, '|') || isP(p, j, '&')) continue;
    if (!isId(p, j, 'extends')) return j;

    const constraint = skipType(p, j + 1, end, depth + 1);
    // `extends` on a new line without a conditional `?` belongs to the next class member, not a type.
    if (constraint < 0) return p.toks[j]!.nl ? j : -1;
    if (!isP(p, constraint, '?')) return p.toks[j]!.nl && constraint < end ? j : constraint;
    const whenTrue = skipType(p, constraint + 1, end, depth + 1);
    if (whenTrue < 0 || !isP(p, whenTrue, ':')) return -1;
    j = whenTrue + 1;
  }
}

/** Skip an annotation the type reader rejects, up to where a declaration can continue. */
function skipUnreadableType(p: Parser, i: number, end: number): number {
  let j = i;
  while (j < end) {
    const t = p.toks[j]!;
    if (t.k === 'p' && (t.v === ',' || t.v === ';' || t.v === '=')) return j;
    if (j > i && t.nl && !continuesLine(p, j)) return j;
    j = t.k === 'p' && (t.v === '(' || t.v === '[' || t.v === '{') && t.match > j ? t.match + 1 : j + 1;
  }
  return end;
}

/** Index after an optional `: Type` annotation at `i`. */
function skipAnnotation(p: Parser, i: number, end: number): number {
  if (!isP(p, i, ':')) return i;
  const typeEnd = skipType(p, i + 1, end);
  return typeEnd > 0 ? typeEnd : skipUnreadableType(p, i + 1, end);
}

/** Advance past one decorator at `i`, optionally scanning callbacks in its call or parenthesized parts. */
function walkDecorator(p: Parser, i: number, end: number, scan: boolean): number {
  let j = i + 1;
  if (p.toks[j]?.k === 'id') j++;
  while (j < end) {
    if (isP(p, j, '.') && p.toks[j + 1]?.k === 'id') {
      j += 2;
      continue;
    }
    const callIdx = isP(p, j, '<') ? skipAngle(p, j, end) : j;
    if (callIdx >= 0 && isPairedOpen(p, callIdx, '(')) {
      const close = p.toks[callIdx]!.match;
      if (scan) scanList(p, callIdx + 1, close);
      j = close + 1;
      continue;
    }
    break;
  }
  return j;
}

function skipDecorator(p: Parser, i: number, end: number): number {
  return walkDecorator(p, i, end, false);
}

/** Emit barriers for callbacks passed to the decorators between `from` and `to`. */
function scanDecorators(p: Parser, from: number, to: number): void {
  let i = from;
  while (i < to) i = isP(p, i, '@') ? walkDecorator(p, i, to, true) : i + 1;
}

function matchArrowHeader(p: Parser, i: number, end: number): ArrowHeader | null {
  const first = p.toks[i];
  if (!first || i >= end) return null;
  if (first.k === 'id' && first.v !== 'async') {
    return isP(p, i + 1, '=>')
      ? { startIdx: i, paramOpen: -1, paramClose: -1, arrowIdx: i + 1, hasReturnType: false }
      : null;
  }
  let header = p.arrowHeaders.get(i);
  if (header === undefined) {
    header = readArrowHeader(p, i);
    p.arrowHeaders.set(i, header);
  }
  return header !== null && header.arrowIdx < end ? header : null;
}

/** True when `(open..close)` has the shape of a parameter list rather than an arbitrary expression. */
function canBeParamList(p: Parser, open: number, close: number): boolean {
  const { toks } = p;
  let i = open + 1;
  while (i < close) {
    if (isP(p, i, '...')) i++;
    const t = toks[i]!;
    if (t.k === 'id') i++;
    else if (isPairedOpen(p, i, '{') || isPairedOpen(p, i, '[')) i = t.match + 1;
    else return false;
    if (isP(p, i, '?')) {
      i++;
      if (i < close && !isP(p, i, ':') && !isP(p, i, ',') && !isP(p, i, '=')) return false;
    }
    if (isP(p, i, ':')) {
      const after = skipType(p, i + 1, close);
      if (after < 0) return false;
      i = after;
    }
    if (isP(p, i, '=')) {
      i++;
      while (i < close && !isP(p, i, ',')) {
        const cur = toks[i]!;
        if ((cur.k === 'p' && (cur.v === '(' || cur.v === '[' || cur.v === '{')) || cur.k === 'jsx') {
          if (cur.match <= i) return false;
          i = cur.match + 1;
        } else if (cur.k === 'tplHead') {
          const after = skipTemplateType(p, i);
          if (after < 0) return false;
          i = after;
        } else if (cur.k === 'p' && cur.v === '<') {
          const after = skipAngle(p, i, close);
          i = after > 0 ? after : i + 1;
        } else {
          i++;
        }
      }
    }
    if (i === close) return true;
    if (!isP(p, i, ',')) return false;
    i++;
  }
  return true;
}

function readArrowHeader(p: Parser, i: number): ArrowHeader | null {
  const { toks } = p;
  const end = toks.length;
  let j = i;
  if (isId(p, j, 'async') && toks[j + 1] !== undefined && !toks[j + 1]!.nl && !isP(p, j + 1, '=>')) j++;
  if (toks[j]!.k === 'id') {
    return isP(p, j + 1, '=>')
      ? { startIdx: i, paramOpen: -1, paramClose: -1, arrowIdx: j + 1, hasReturnType: false }
      : null;
  }
  if (isP(p, j, '<')) j = skipAngle(p, j, end);
  if (!isPairedOpen(p, j, '(')) return null;
  const paramClose = toks[j]!.match;
  const base = { startIdx: i, paramOpen: j, paramClose };
  if (isP(p, paramClose + 1, '=>')) return { ...base, arrowIdx: paramClose + 1, hasReturnType: false };
  if (!isP(p, paramClose + 1, ':') || !canBeParamList(p, j, paramClose)) return null;
  const typeEnd = skipType(p, paramClose + 2, end);
  return isP(p, typeEnd, '=>') ? { ...base, arrowIdx: typeEnd, hasReturnType: true } : null;
}

/** True when `(open..close)` uses parameter-only syntax that cannot be a parenthesized expression. */
function isArrowOnlyParamList(p: Parser, open: number, close: number): boolean {
  const first = open + 1;
  if (first === close || isP(p, first, '...')) return true;
  const t = p.toks[first]!;
  const afterFirst = isPairedOpen(p, first, '{') || isPairedOpen(p, first, '[') ? t.match + 1 : first + 1;
  if (isP(p, afterFirst, ':')) return true;
  return isP(p, afterFirst, '?') && (isP(p, afterFirst + 1, ':') || isP(p, afterFirst + 1, ',') || afterFirst + 1 === close);
}

/** True when an unmatched `:` follows a concise arrow body at `start`, proving an outer conditional still awaits its `:`. */
function hasTrailingConditionalColon(p: Parser, start: number): boolean {
  const cached = p.ternaryDrops.get(start);
  if (cached !== undefined) return cached < 0;
  const { toks } = p;
  // Walk each top-level token in this bracket segment once, recording its `?`−`:` balance, then
  // compute suffix minimums backwards so every position in the segment answers in O(1).
  const visited: Array<{ pos: number; depth: number }> = [];
  let depth = 0;
  let j = start;
  while (j < toks.length) {
    const known = p.ternaryDrops.get(j);
    if (known !== undefined) {
      depth += known;
      break;
    }
    visited.push({ pos: j, depth });
    const t = toks[j]!;
    if (t.k === 'tplMid' || t.k === 'tplTail' || t.k === 'jsxEnd') break;
    if (t.k === 'jsx') {
      if (t.match <= j) break;
      j = t.match + 1;
      continue;
    }
    if (t.k === 'tplHead') {
      const after = skipTemplateType(p, j);
      if (after < 0) break;
      j = after;
      continue;
    }
    if (t.k === 'p') {
      if (t.v === ';' || t.v === ',' || t.v === ')' || t.v === ']' || t.v === '}') break;
      if (t.v === '(' || t.v === '[' || t.v === '{') {
        if (t.match <= j) break;
        if (t.v === '(' && isP(p, t.match + 1, ':') && isArrowOnlyParamList(p, j, t.match)) {
          const inner = matchArrowHeader(p, j, toks.length);
          if (inner !== null) {
            j = inner.arrowIdx + 1;
            continue;
          }
        }
        j = t.match + 1;
        continue;
      }
      if (t.v === '?') depth++;
      else if (t.v === ':') depth--;
    }
    j++;
  }
  let minDepth = depth;
  for (let k = visited.length - 1; k >= 0; k--) {
    const item = visited[k]!;
    p.ternaryDrops.set(item.pos, minDepth - item.depth);
    if (item.depth < minDepth) minDepth = item.depth;
  }
  return (p.ternaryDrops.get(start) ?? 0) < 0;
}

/** In `a ? (b) : c => d` the colon belongs to the conditional, not to an arrow return type. */
function isConditionalColon(p: Parser, header: ArrowHeader): boolean {
  if (!header.hasReturnType) return false;
  // Only a single identifier between `:` and `=>` can double as the false branch's parameter.
  if (header.arrowIdx !== header.paramClose + 3 || p.toks[header.paramClose + 2]!.k !== 'id') return false;
  if (isArrowOnlyParamList(p, header.paramOpen, header.paramClose)) return false;
  const body = header.arrowIdx + 1;
  if (isPairedOpen(p, body, '{')) return !isP(p, p.toks[body]!.match + 1, ':');
  return !hasTrailingConditionalColon(p, body);
}

function continuesLine(p: Parser, i: number): boolean {
  const t = p.toks[i]!;
  if (t.k === 'tpl' || t.k === 'tplHead') return true;
  if (t.k === 'id') return t.v === 'in' || t.v === 'instanceof';
  if (t.k !== 'p') return false;
  if (t.v === '(') return matchArrowHeader(p, i, p.toks.length) === null;
  return CONTINUATION_PUNCT.has(t.v);
}

function breaksStatement(p: Parser, prev: number, i: number, operand: boolean): boolean {
  const prevTok = p.toks[prev];
  if (
    prevTok && prevTok.k === 'id' && RESTRICTED_KEYWORDS.has(prevTok.v)
    && !isP(p, prev - 1, '.') && !isP(p, prev - 1, '?.')
  ) return true;
  return operand && !continuesLine(p, i);
}

/** Read the `{...}` body at `open` into `rec`; an unclosed body drops it. Returns the next token index. */
function parseBody(p: Parser, open: number, rec: Rec): number {
  if (!isPairedOpen(p, open, '{')) {
    rec.drop = true;
    return open + 1;
  }
  const { line, match } = p.toks[open]!;
  rec.headEndLine = line;
  p.scopes.push(rec.idx);
  parseStatements(p, open + 1, match);
  p.scopes.pop();
  closeRec(rec, p.toks[match]!);
  return match + 1;
}

function parseArrow(p: Parser, header: ArrowHeader, end: number, rec: Rec): number {
  const body = header.arrowIdx + 1;
  p.scopes.push(rec.idx);
  if (header.paramOpen >= 0) parseParams(p, header.paramOpen, header.paramClose);
  p.scopes.pop();
  if (isP(p, body, '{')) return parseBody(p, body, rec);

  rec.headEndLine = p.toks[header.arrowIdx]!.line;
  p.scopes.push(rec.idx);
  const next = scanExpr(p, body, end, { stopComma: true });
  p.scopes.pop();
  closeRec(rec, p.toks[next - 1]!);
  return next;
}

function parseAnonymousArrow(p: Parser, header: ArrowHeader, end: number): number {
  return parseArrow(p, header, end, openRec(p, 'anonymous', '', p.toks[header.startIdx]!));
}

/** True when a signature may end right before `i`: at a body, a terminator or a new line. */
function endsSignature(p: Parser, i: number, end: number): boolean {
  const t = p.toks[i];
  if (t === undefined || i >= end || t.nl) return true;
  return t.k === 'p' && (t.v === '{' || t.v === ';' || t.v === ',');
}

/**
 * Type parameters, parameters, return type and body of a declaration, function expression or
 * method starting right after its name. Always settles `rec`; returns the next token index.
 */
function parseCallable(p: Parser, afterName: number, end: number, rec: Rec): number {
  const { toks } = p;
  const open = isP(p, afterName, '<') ? skipAngle(p, afterName, end) : afterName;
  if (open < 0) return closeUnreadable(p, rec, afterName, end);
  if (!isPairedOpen(p, open, '(')) {
    rec.drop = true;
    return open;
  }
  const close = toks[open]!.match;
  p.scopes.push(rec.idx);
  parseParams(p, open, close);
  p.scopes.pop();

  let next = close + 1;
  if (isP(p, next, ':')) {
    const typeEnd = skipType(p, next + 1, end);
    if (typeEnd < 0 || !endsSignature(p, typeEnd, end)) return closeUnreadable(p, rec, next + 1, end);
    next = typeEnd;
  }
  if (isP(p, next, '{')) return parseBody(p, next, rec);
  if (isP(p, next, ';') && toks[next]!.line === toks[next - 1]!.endLine) next++;
  closeRec(rec, toks[next - 1]!);
  return next;
}

function indexAfterFunctionName(p: Parser, fnIdx: number): number {
  let i = fnIdx + 1;
  if (isP(p, i, '*')) i++;
  return p.toks[i]?.k === 'id' ? i + 1 : i;
}

function parseFunctionDeclaration(p: Parser, startIdx: number, fnIdx: number, end: number): number {
  const afterName = indexAfterFunctionName(p, fnIdx);
  const nameTok = p.toks[afterName - 1]!;
  const isNamed = afterName - 1 > fnIdx && nameTok.k === 'id';
  const name = isNamed ? `${nameTok.v}${makeSignature(p, afterName, end, nameTok.line)}` : '';
  const rec = openRec(p, isNamed ? 'function' : 'anonymous', name, p.toks[startIdx]!);
  return parseCallable(p, afterName, end, rec);
}

function parseParams(p: Parser, open: number, close: number): void {
  const { toks } = p;
  let i = open + 1;
  while (i < close) {
    const before = i;
    while (isP(p, i, '@')) i = skipDecorator(p, i, close);
    scanDecorators(p, before, i);
    while (
      toks[i]!.k === 'id' && PARAM_MODIFIERS.has(toks[i]!.v)
      && (toks[i + 1]!.k === 'id' || isP(p, i + 1, '{') || isP(p, i + 1, '['))
    ) i++;
    if (isP(p, i, '...')) i++;
    if (i < close && toks[i]!.k === 'id') i++;
    else i = parsePattern(p, i);
    if (isP(p, i, '?')) i++;
    i = skipAnnotation(p, i, close);
    if (isP(p, i, '=')) i = scanExpr(p, i + 1, close, { stopComma: true });
    if (isP(p, i, ',')) i++;
    if (i === before) i++;
  }
}

/** Scan the defaults of a destructuring pattern at `i`; returns `i` when there is no pattern. */
function parsePattern(p: Parser, i: number): number {
  if (isPairedOpen(p, i, '{')) parseObjectLiteral(p, i + 1, p.toks[i]!.match);
  else if (isPairedOpen(p, i, '[')) scanList(p, i + 1, p.toks[i]!.match);
  else return i;
  return p.toks[i]!.match + 1;
}

function isObjectKeyEnd(p: Parser, i: number): boolean {
  const t = p.toks[i];
  return t === undefined || (t.k === 'p' && ['(', ':', ',', '=', '}', '<'].includes(t.v));
}

function parseObjectLiteral(p: Parser, from: number, end: number): void {
  const { toks } = p;
  let i = from;
  while (i < end) {
    const before = i;
    if (isP(p, i, '...')) {
      i = scanExpr(p, i + 1, end, { stopComma: true });
    } else if (!isP(p, i, ',')) {
      let k = i;
      while (
        (isId(p, k, 'async') || isId(p, k, 'get') || isId(p, k, 'set')) && !isObjectKeyEnd(p, k + 1)
      ) k++;
      if (isP(p, k, '*')) k++;
      const isComputed = isPairedOpen(p, k, '[');
      const after = isComputed ? toks[k]!.match + 1 : k + 1;
      const isMethod = after < end && (isP(p, after, '(') || isP(p, after, '<'));
      const rec = isMethod ? openRec(p, 'anonymous', '', toks[before]!) : null;
      if (isComputed) scanList(p, k + 1, after - 1);
      if (rec) i = parseCallable(p, after, end, rec);
      else if (isP(p, after, ':') || isP(p, after, '=')) i = scanExpr(p, after + 1, end, { stopComma: true });
      else i = after;
    }
    if (isP(p, i, ',') || i === before) i++;
  }
}

function scanList(p: Parser, from: number, end: number): void {
  let i = from;
  while (i < end) {
    const next = scanExpr(p, i, end, { stopComma: true });
    i = next > i ? next : i + 1;
    if (isP(p, i, ',') || isP(p, i, ';')) i++;
  }
}

function scanTemplate(p: Parser, i: number, end: number): number {
  let part = i;
  for (;;) {
    const next = p.toks[part]!.match;
    if (next < 0) return Math.min(part + 1, end);
    scanList(p, part + 1, next);
    if (p.toks[next]!.k === 'tplTail') return next + 1;
    part = next;
  }
}

/** Scan the `{...}` groups of one JSX element; nested elements are already flattened into it. */
function scanJsx(p: Parser, i: number): number {
  const close = p.toks[i]!.match;
  if (close < 0) return i + 1;
  let j = i + 1;
  while (j < close) {
    if (!isPairedOpen(p, j, '{')) {
      j++;
      continue;
    }
    scanList(p, j + 1, p.toks[j]!.match);
    j = p.toks[j]!.match + 1;
  }
  return close + 1;
}

/** Function, class or arrow function that starts an operand at `i`; -1 when there is none. */
function parseCallableOperand(p: Parser, i: number, end: number, inConditional: boolean): number {
  const fnIdx = functionKeywordAt(p, i);
  if (fnIdx >= 0) return parseCallable(p, indexAfterFunctionName(p, fnIdx), end, openRec(p, 'anonymous', '', p.toks[i]!));
  if (isId(p, i, 'class')) return parseClass(p, i, i, end, false);
  const header = matchArrowHeader(p, i, end);
  if (header === null || (inConditional && isConditionalColon(p, header))) return -1;
  return parseAnonymousArrow(p, header, end);
}

/** Index of the `function` keyword of a (possibly async) function starting at `i`, or -1. */
function functionKeywordAt(p: Parser, i: number): number {
  if (isId(p, i, 'function')) return i;
  return isId(p, i, 'async') && isId(p, i + 1, 'function') && !p.toks[i + 1]!.nl ? i + 1 : -1;
}

/**
 * Scan one expression from `start`, emitting anonymous entries for runtime callbacks and
 * stopping at `;`, an unmatched `:`, an optional top-level `,`, or an automatic-semicolon
 * break. Returns the index of the first token it did not consume.
 */
function scanExpr(p: Parser, start: number, end: number, opts: ExprOptions = {}): number {
  const { toks } = p;
  let i = start;
  let operand = false;
  let openConditionals = 0;

  while (i < end) {
    const t = toks[i]!;
    if (t.k === 'tplMid' || t.k === 'tplTail' || t.k === 'jsxEnd') return i;
    if (t.k === 'p') {
      if (t.v === ';' || t.v === ')' || t.v === ']' || t.v === '}') return i;
      if (t.v === ',' && opts.stopComma) return i;
      if (t.v === ':') {
        if (openConditionals === 0) return i;
        openConditionals--;
        operand = false;
        i++;
        continue;
      }
    }
    if (i > start && t.nl && breaksStatement(p, i - 1, i, operand)) return i;

    if (t.k === 'jsx' || t.k === 'tplHead') {
      i = t.k === 'jsx' ? scanJsx(p, i) : scanTemplate(p, i, end);
      operand = true;
      continue;
    }
    if (t.k === 'id' && i > start && (isP(p, i - 1, '.') || isP(p, i - 1, '?.'))) {
      operand = true;
      i++;
      continue;
    }
    if (!operand && t.k === 'p' && t.v === '@') {
      let j = i;
      while (isP(p, j, '@')) j = skipDecorator(p, j, end);
      if (isId(p, j, 'class')) {
        i = parseClass(p, i, j, end, false);
        operand = true;
        continue;
      }
      scanDecorators(p, i, j);
      i = Math.max(j, i + 1);
      continue;
    }
    if (!operand && (t.k === 'id' || t.v === '(' || t.v === '<')) {
      const next = parseCallableOperand(p, i, end, openConditionals > 0);
      if (next >= 0) {
        i = next;
        operand = true;
        continue;
      }
    }
    if (t.k === 'id') {
      const typeEnd: number = operand && (t.v === 'as' || t.v === 'satisfies') ? skipType(p, i + 1, end) : -1;
      operand = typeEnd > 0 || !OPERATOR_KEYWORDS.has(t.v);
      i = typeEnd > 0 ? typeEnd : i + 1;
      continue;
    }
    if (t.k !== 'p') {
      operand = true;
      i++;
      continue;
    }
    if (t.v === '{' && (operand || opts.heritage)) return i;
    if (t.v === '(' || t.v === '[' || t.v === '{') {
      // Code after an unclosed bracket is read as statements again.
      if (t.match <= i) return i + 1;
      if (t.v === '{') parseObjectLiteral(p, i + 1, t.match);
      else scanList(p, i + 1, t.match);
      i = t.match + 1;
      operand = true;
      continue;
    }
    const isTypeArgs = operand || (i > start && isP(p, i - 1, '?.'));
    if (t.v === '<' && !isTypeArgs) {
      const castEnd = skipType(p, i + 1, end);
      if (isP(p, castEnd, '>')) {
        i = castEnd + 1;
        continue;
      }
    }
    if (t.v === '<' && isTypeArgs) {
      const argsEnd = opts.heritage ? skipAngle(p, i, end) : skipTypeArguments(p, i, end);
      if (argsEnd > 0) {
        i = argsEnd;
        continue;
      }
      if (opts.heritage) return i;
    }
    if (t.v === '?' && operand) openConditionals++;
    if (t.v !== '!' && t.v !== '++' && t.v !== '--') operand = false;
    i++;
  }
  return i;
}

/** `function () {}.bind(this)`, an immediate call or a cast: the function is only part of the value. */
function isPartOfLargerValue(p: Parser, fnIdx: number, end: number): boolean {
  const afterName = indexAfterFunctionName(p, fnIdx);
  const open = isP(p, afterName, '<') ? skipAngle(p, afterName, end) : afterName;
  if (!isPairedOpen(p, open, '(')) return false;
  let body = p.toks[open]!.match + 1;
  if (isP(p, body, ':')) body = skipType(p, body + 1, end);
  if (!isPairedOpen(p, body, '{')) return false;
  const after = p.toks[body]!.match + 1;
  const next = p.toks[after];
  if (next === undefined || after >= end || (next.nl && !continuesLine(p, after))) return false;
  return next.k !== 'p' || (next.v !== ';' && next.v !== ',');
}

/** Read the value of a variable or class field; `rec` is the named entry it produced, if any. */
function parseInitializer(p: Parser, i: number, end: number, ctx: InitContext): { next: number; rec: Rec | null } {
  const startTok = p.toks[ctx.startIdx]!;
  const fnIdx = functionKeywordAt(p, i);
  const arrow = fnIdx < 0 ? matchArrowHeader(p, i, end) : null;
  if (ctx.name !== null && (arrow !== null || (fnIdx >= 0 && !isPartOfLargerValue(p, fnIdx, end)))) {
    const rec = openRec(p, ctx.kind, ctx.name, startTok);
    p.scopes.push(rec.idx);
    scanDecorators(p, ctx.startIdx, ctx.nameIdx);
    p.scopes.pop();
    const next = arrow !== null
      ? parseArrow(p, arrow, end, rec)
      : parseCallable(p, indexAfterFunctionName(p, fnIdx), end, rec);
    return { next, rec };
  }

  scanDecorators(p, ctx.startIdx, ctx.nameIdx);
  if (ctx.constKind === null || ctx.name === null) {
    return { next: scanExpr(p, i, end, { stopComma: true }), rec: null };
  }
  const rec = openRec(p, ctx.constKind, ctx.name, startTok);
  p.scopes.push(rec.idx);
  const next = scanExpr(p, i, end, { stopComma: true });
  p.scopes.pop();
  closeRec(rec, p.toks[next - 1]!);
  return { next, rec };
}

/** Consume a `;` after the declaration `rec`, extending its range when both share a line. */
function consumeTerminator(p: Parser, i: number, rec: Rec | null): number {
  if (!isP(p, i, ';')) return i;
  const semicolon = p.toks[i]!;
  if (rec && semicolon.line === p.toks[i - 1]!.endLine) closeRec(rec, semicolon);
  return i + 1;
}

function parseVariableStatement(p: Parser, startIdx: number, keywordIdx: number, end: number, exported: boolean): number {
  const { toks } = p;
  const constKind = exported && p.scopes.length === 0 ? toks[keywordIdx]!.v : null;
  let i = keywordIdx + 1;
  let rec: Rec | null = null;

  while (i < end) {
    const nameIdx = i;
    const name = toks[i]!.k === 'id' ? toks[i]!.v : null;
    i = name !== null ? i + 1 : parsePattern(p, i);
    if (i === nameIdx) break;
    if (isP(p, i, '!')) i++;
    i = skipAnnotation(p, i, end);
    const declStart = nameIdx === keywordIdx + 1 ? startIdx : nameIdx;
    rec = null;
    if (isP(p, i, '=')) {
      const init = parseInitializer(p, i + 1, end, { name, startIdx: declStart, nameIdx, kind: 'function', constKind });
      i = init.next;
      rec = init.rec;
    } else if (constKind !== null && name !== null) {
      rec = openRec(p, constKind, name, toks[declStart]!);
      closeRec(rec, toks[i - 1]!);
    }
    if (!isP(p, i, ',')) break;
    i++;
  }
  return consumeTerminator(p, i, rec);
}

function parseClassBody(p: Parser, open: number, close: number): void {
  let i = open + 1;
  while (i < close) {
    if (isP(p, i, ';')) i++;
    else i = Math.max(parseClassMember(p, i, close), i + 1);
  }
}

function parseClassMember(p: Parser, memberStart: number, close: number): number {
  const { toks } = p;
  let i = memberStart;
  while (isP(p, i, '@')) i = skipDecorator(p, i, close);
  if (isId(p, i, 'static') && isPairedOpen(p, i + 1, '{')) {
    const block = toks[i + 1]!;
    parseStatements(p, i + 2, block.match);
    return block.match + 1;
  }
  while (
    i < close && toks[i]!.k === 'id' && MEMBER_MODIFIERS.has(toks[i]!.v)
    && !(toks[i + 1]!.k === 'p' && MEMBER_NAME_FOLLOWERS.has(toks[i + 1]!.v))
    && !(toks[i + 1]!.nl && !MULTILINE_MEMBER_MODIFIERS.has(toks[i]!.v))
  ) i++;
  if (isP(p, i, '*')) i++;
  if (i >= close) return close;

  const nameIdx = i;
  const key = toks[nameIdx]!;
  const isComputed = isPairedOpen(p, nameIdx, '[');
  if (!isComputed && key.k !== 'id' && key.k !== 'str' && key.k !== 'num') return nameIdx + 1;
  // Quoted and computed names cannot be addressed by symbol, so such methods stay barriers.
  const name = key.k === 'id' ? key.v : null;
  let afterKey = isComputed ? key.match + 1 : nameIdx + 1;
  if (isP(p, afterKey, '?') || isP(p, afterKey, '!')) afterKey++;

  if (isP(p, afterKey, '(') || isP(p, afterKey, '<')) {
    const signature = name !== null ? `${name}${makeSignature(p, afterKey, close, key.line)}` : '';
    const rec = openRec(p, name !== null ? 'method' : 'anonymous', signature, toks[memberStart]!);
    p.scopes.push(rec.idx);
    scanDecorators(p, memberStart, nameIdx);
    if (isComputed) scanList(p, nameIdx + 1, key.match);
    p.scopes.pop();
    return parseCallable(p, afterKey, close, rec);
  }

  if (isComputed) scanList(p, nameIdx + 1, key.match);
  i = skipAnnotation(p, afterKey, close);
  if (!isP(p, i, '=')) {
    scanDecorators(p, memberStart, nameIdx);
    return i;
  }
  const init = parseInitializer(p, i + 1, close, { name, startIdx: memberStart, nameIdx, kind: 'method', constKind: null });
  return consumeTerminator(p, init.next, init.rec);
}

/**
 * Walk a class, interface or enum header and return the index of the token that ends it:
 * the body `{`, an unreadable `<`, or anything that cannot belong to a header.
 */
function scanHeader(p: Parser, from: number, end: number, scanHeritage: boolean): number {
  let i = from;
  while (i < end) {
    const t = p.toks[i]!;
    if (t.k === 'id') {
      if (
        HEADER_STOP_KEYWORDS.has(t.v) && !isP(p, i - 1, '.')
        && !(t.v === 'import' && isPairedOpen(p, i + 1, '('))
      ) return i;
      i = scanHeritage && t.v === 'extends' ? scanExpr(p, i + 1, end, { heritage: true }) : i + 1;
      continue;
    }
    if (t.k !== 'p') return i;
    if (t.v === '<') {
      const after = skipAngle(p, i, end);
      if (after < 0) return i;
      i = after;
    } else if (isPairedOpen(p, i, '(')) i = t.match + 1;
    else if (t.v === ',' || t.v === '.') i++;
    else return i;
  }
  return i;
}

function parseClass(p: Parser, startIdx: number, classIdx: number, end: number, isDeclaration: boolean): number {
  const nameTok = p.toks[classIdx + 1];
  const hasName = nameTok !== undefined && nameTok.k === 'id' && nameTok.v !== 'extends' && nameTok.v !== 'implements';
  const isNamed = isDeclaration && hasName;
  const rec = openRec(p, isNamed ? 'class' : 'anonymous', isNamed ? nameTok.v : '', p.toks[startIdx]!);
  p.scopes.push(rec.idx);
  scanDecorators(p, startIdx, classIdx);
  const open = scanHeader(p, classIdx + (hasName ? 2 : 1), end, true);
  if (isPairedOpen(p, open, '{')) parseClassBody(p, open, p.toks[open]!.match);
  p.scopes.pop();
  return closeAtBody(p, rec, open, end);
}

/** Settle `rec` with the body at `open`, whose content is already read; returns the next token index. */
function closeAtBody(p: Parser, rec: Rec, open: number, end: number): number {
  if (isP(p, open, '<')) return closeUnreadable(p, rec, open, end);
  if (!isPairedOpen(p, open, '{')) {
    rec.drop = true;
    return isP(p, open, '{') ? open + 1 : open;
  }
  const { line, match } = p.toks[open]!;
  rec.headEndLine = line;
  closeRec(rec, p.toks[match]!);
  return match + 1;
}

function parseBracedType(p: Parser, startIdx: number, keywordIdx: number, end: number): number {
  const kind = p.toks[keywordIdx]!.v;
  const rec = openRec(p, kind, p.toks[keywordIdx + 1]!.v, p.toks[startIdx]!);
  const open = scanHeader(p, keywordIdx + 2, end, false);
  if (kind === 'enum' && isPairedOpen(p, open, '{')) scanList(p, open + 1, p.toks[open]!.match);
  return closeAtBody(p, rec, open, end);
}

function parseTypeAlias(p: Parser, startIdx: number, typeIdx: number, end: number): number {
  const equals = isP(p, typeIdx + 2, '<') ? skipAngle(p, typeIdx + 2, end) : typeIdx + 2;
  if (!isP(p, equals, '=')) return typeIdx + 1;
  const rec = openRec(p, 'type', p.toks[typeIdx + 1]!.v, p.toks[startIdx]!);
  const typeEnd = skipType(p, equals + 1, end);
  const next = typeEnd > 0 ? typeEnd : skipUnreadableType(p, equals + 1, end);
  closeRec(rec, p.toks[next - 1]!);
  return consumeTerminator(p, next, rec);
}

function isUsingDeclaration(p: Parser, i: number): boolean {
  const next = p.toks[i + 1];
  if (!isId(p, i, 'using') || next === undefined || next.k !== 'id' || next.nl) return false;
  if (!OPERATOR_KEYWORDS.has(next.v)) return true;
  return isP(p, i + 2, '=') || isP(p, i + 2, ':') || isId(p, i + 2, 'of');
}

/** Skip a `for` loop's variable initializer list so type annotations are not scanned as expressions. */
function scanForInit(p: Parser, from: number, close: number): number {
  let j = from;
  if (isId(p, j, 'await') && isUsingDeclaration(p, j + 1) && !p.toks[j + 1]!.nl) j += 2;
  else if (isId(p, j, 'const') || isId(p, j, 'let') || isId(p, j, 'var') || isUsingDeclaration(p, j)) j++;
  else return from;

  while (j < close) {
    const start = j;
    if (p.toks[j]!.k === 'id') j++;
    else j = parsePattern(p, j);
    if (j === start) break;
    if (isP(p, j, '!')) j++;
    j = skipAnnotation(p, j, close);
    if (isP(p, j, '=')) j = scanExpr(p, j + 1, close, { stopComma: true });
    if (!isP(p, j, ',')) break;
    j++;
  }
  return j;
}

function parseKeywordHead(p: Parser, i: number): number {
  const open = isId(p, i + 1, 'await') ? i + 2 : i + 1;
  if (!isPairedOpen(p, open, '(')) return open;
  const close = p.toks[open]!.match;
  const rest = isId(p, i, 'for') ? scanForInit(p, open + 1, close) : open + 1;
  scanList(p, rest, close);
  return close + 1;
}

/** `namespace A.B {`, `module 'x' {` or `global {`: members are listed as if outside; -1 when not a block. */
function parseNamespace(p: Parser, i: number): number {
  let open = i + 1;
  if (!isId(p, i, 'global')) {
    const name = p.toks[open];
    if (name === undefined || (name.k !== 'id' && name.k !== 'str')) return -1;
    open++;
    while (isP(p, open, '.') && p.toks[open + 1]?.k === 'id') open += 2;
  }
  if (!isPairedOpen(p, open, '{')) return -1;
  const close = p.toks[open]!.match;
  parseStatements(p, open + 1, close);
  return close + 1;
}

/** Declaration or control-flow head introduced by the keyword at `i`; -1 when it is an expression. */
function parseKeywordStatement(p: Parser, startIdx: number, i: number, end: number, exported: boolean): number {
  const next = p.toks[i + 1];
  const hasNameNext = next !== undefined && next.k === 'id';
  switch (p.toks[i]!.v) {
    case 'function':
    case 'async': {
      const fnIdx = functionKeywordAt(p, i);
      return fnIdx >= 0 ? parseFunctionDeclaration(p, startIdx, fnIdx, end) : -1;
    }
    case 'class':
      return parseClass(p, startIdx, i, end, true);
    case 'interface':
    case 'enum':
      return hasNameNext ? parseBracedType(p, startIdx, i, end) : -1;
    case 'type':
      return hasNameNext && !next.nl && (isP(p, i + 2, '=') || isP(p, i + 2, '<'))
        ? parseTypeAlias(p, startIdx, i, end)
        : -1;
    case 'const':
      return isId(p, i + 1, 'enum') && p.toks[i + 2]?.k === 'id'
        ? parseBracedType(p, startIdx, i + 1, end)
        : parseVariableStatement(p, startIdx, i, end, exported);
    case 'let':
    case 'var':
      return hasNameNext || isP(p, i + 1, '{') || isP(p, i + 1, '[')
        ? parseVariableStatement(p, startIdx, i, end, exported)
        : -1;
    case 'using':
      return isUsingDeclaration(p, i) ? parseVariableStatement(p, startIdx, i, end, exported) : -1;
    case 'await':
      return isUsingDeclaration(p, i + 1) && !next!.nl
        ? parseVariableStatement(p, startIdx, i + 1, end, exported)
        : -1;
    case 'namespace':
    case 'module':
    case 'global':
      return parseNamespace(p, i);
    case 'if':
    case 'while':
    case 'for':
    case 'with':
    case 'switch':
    case 'catch':
      return parseKeywordHead(p, i);
    case 'else':
    case 'try':
    case 'finally':
    case 'do':
    case 'break':
    case 'continue':
    case 'debugger':
      return i + 1;
    case 'case': {
      const stop = scanExpr(p, i + 1, end);
      return isP(p, stop, ':') ? stop + 1 : stop;
    }
    default:
      return isP(p, i + 1, ':') && !exported ? i + 2 : -1;
  }
}

function parseStatement(p: Parser, i: number, end: number): number {
  const { toks } = p;
  if (isP(p, i, ';')) return i + 1;
  if (isP(p, i, '{')) {
    if (!isPairedOpen(p, i, '{')) return i + 1;
    parseStatements(p, i + 1, toks[i]!.match);
    return toks[i]!.match + 1;
  }

  let j = i;
  while (isP(p, j, '@')) j = skipDecorator(p, j, end);
  const exported = isId(p, j, 'export');
  if (exported) {
    j++;
    if (isId(p, j, 'default')) j++;
    while (isP(p, j, '@')) j = skipDecorator(p, j, end);
  }
  while (isId(p, j, 'declare') && toks[j + 1]?.k === 'id' && !toks[j + 1]!.nl) j++;
  if (isId(p, j, 'abstract') && isId(p, j + 1, 'class') && !toks[j + 1]!.nl) j++;
  if (j >= end) return end;

  if (!isId(p, j, 'class')) scanDecorators(p, i, j);
  if (toks[j]!.k === 'id') {
    const next = parseKeywordStatement(p, i, j, end, exported);
    if (next >= 0) return next;
  }
  const stop = scanExpr(p, j, end);
  return isP(p, stop, ';') ? stop + 1 : stop;
}

function parseStatements(p: Parser, from: number, end: number): void {
  let i = from;
  while (i < end) i = Math.max(parseStatement(p, i, end), i + 1);
}

function isDefinition(rec: Rec): boolean {
  return rec.entry.kind === 'function' || rec.entry.kind === 'method' || rec.entry.kind === 'class';
}

function markAmbiguous(entry: OutlineEntry, sharedLine: number): void {
  if (entry.kind === 'class') {
    // Clamp the class to the shared line so its members on other lines stay addressable.
    entry.scopeEndLine = entry.endLine;
    entry.startLine = sharedLine;
    entry.endLine = sharedLine;
  }
  entry.kind = 'ambiguous';
  entry.name = extractOutlineBaseName(entry.name);
}

/**
 * Definitions that cannot be read on their own by line range become `ambiguous`: those that
 * share a boundary line with a neighbouring definition or callback, and those that start in
 * the header of the scope directly around them.
 */
function resolveSharedLines(recs: Rec[]): OutlineEntry[] {
  const kept = recs.filter((rec) => !rec.drop);
  const scopes = kept.filter((rec) => isDefinition(rec) || rec.entry.kind === 'anonymous');
  // Two scopes that do not contain each other touch on a line exactly when one ends before the
  // other starts there, so the earliest end and the latest start per line decide every pair.
  const firstEndOnLine = new Map<number, number>();
  const lastStartOnLine = new Map<number, number>();
  for (const { entry, startPos, endPos } of scopes) {
    firstEndOnLine.set(entry.endLine, Math.min(firstEndOnLine.get(entry.endLine) ?? Infinity, endPos));
    lastStartOnLine.set(entry.startLine, Math.max(lastStartOnLine.get(entry.startLine) ?? -1, startPos));
  }

  const scopeAround = new Map<number, Rec | undefined>();
  const isScope = new Set(scopes);
  for (const rec of recs) {
    const parent = recs[rec.parent];
    scopeAround.set(rec.idx, parent === undefined || isScope.has(parent) ? parent : scopeAround.get(parent.idx));
  }

  const sharedLines = new Map<Rec, number>();
  for (const rec of scopes.filter(isDefinition)) {
    const { startLine, endLine } = rec.entry;
    const around = scopeAround.get(rec.idx);
    const startsShared = (firstEndOnLine.get(startLine) ?? Infinity) <= rec.startPos
      || (around !== undefined && startLine <= around.headEndLine);
    if (startsShared) sharedLines.set(rec, startLine);
    else if ((lastStartOnLine.get(endLine) ?? -1) >= rec.endPos) sharedLines.set(rec, endLine);
  }
  for (const [rec, line] of sharedLines) markAmbiguous(rec.entry, line);
  return kept.map((rec) => rec.entry);
}

function parseTsJsOutline(text: string, ext: string): OutlineEntry[] {
  const p: Parser = {
    text,
    toks: tokenizeTsJs(text, JSX_EXTENSIONS.has(ext)),
    recs: [],
    scopes: [],
    angleEnds: new Map(),
    arrowHeaders: new Map(),
    bodyless: { end: -1, stop: -1 },
    ternaryDrops: new Map(),
  };
  try {
    parseStatements(p, 0, p.toks.length);
  } catch (error) {
    // Pathological nesting can exhaust the stack; an empty outline is safer than wrong ranges.
    if (error instanceof RangeError) return [];
    throw error;
  }
  return resolveSharedLines(p.recs);
}

/**
 * Find the 1-based ending line of a brace-delimited or semicolon-terminated declaration
 * starting at 0-based `startIdx` (used for Go, Rust, Java, C#, PHP, and CSS).
 */
function findBraceBlockEnd(lines: string[], startIdx: number, opts: BraceScanOptions = {}): number {
  let braceDepth = 0;
  let parenDepth = 0;
  let typeBraceDepth = 0;
  let seenOpenBrace = false;
  let seenParamOpen = false;
  let seenParamClose = !opts.expectParenHeader;
  let inReturnType = false;
  let lastSigToken = '';
  let prevSigToken = '';
  let quote: '"' | "'" | '`' | null = null;
  let inBlockComment = false;

  const pushToken = (tok: string): void => {
    prevSigToken = lastSigToken;
    lastSigToken = tok;
  };

  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i]!;
    const initialCol = i === startIdx ? (opts.startCol ?? 0) : 0;
    for (let c = initialCol; c < line.length; c++) {
      const ch = line[c]!;
      const next = line[c + 1] ?? '';

      if (inBlockComment) {
        if (ch === '*' && next === '/') {
          inBlockComment = false;
          c++;
        }
        continue;
      }

      if (quote) {
        if (ch === '\\') {
          c++;
          continue;
        }
        if (ch === quote) {
          quote = null;
        }
        continue;
      }

      if (ch === '/' && next === '/') {
        break;
      }
      if (opts.hashComments && ch === '#') {
        break;
      }
      if (ch === '/' && next === '*') {
        inBlockComment = true;
        c++;
        continue;
      }

      if (ch === '"' || ch === "'" || (opts.backtickStrings && ch === '`')) {
        quote = ch as '"' | "'" | '`';
        pushToken(ch);
        continue;
      }

      if (typeBraceDepth > 0) {
        if (ch === '{') {
          typeBraceDepth++;
        } else if (ch === '}') {
          typeBraceDepth--;
          if (typeBraceDepth === 0) {
            pushToken('}');
          }
        }
        continue;
      }

      if (ch === '(' || ch === '[') {
        if (ch === '(' && opts.expectParenHeader && !seenParamClose && parenDepth === 0) {
          seenParamOpen = true;
        }
        parenDepth++;
        pushToken(ch);
        continue;
      }
      if (ch === ')' || ch === ']') {
        if (parenDepth > 0) {
          parenDepth--;
          if (ch === ')' && opts.expectParenHeader && seenParamOpen && !seenParamClose && parenDepth === 0) {
            seenParamClose = true;
          }
        }
        pushToken(ch);
        continue;
      }

      if (ch === ':' && opts.expectParenHeader && seenParamClose && !seenOpenBrace && parenDepth === 0) {
        inReturnType = true;
        pushToken(ch);
        continue;
      }

      if (ch === '{') {
        // Ignore braces inside parameter lists, pre-parameter generics, or post-param type literals.
        if (parenDepth > 0 || (opts.expectParenHeader && !seenParamClose)) {
          pushToken(ch);
          continue;
        }
        const isArrowReturnTypeArrow = !opts.isArrowFunction && inReturnType && prevSigToken === '=' && lastSigToken === '>';
        if (opts.expectParenHeader && !seenOpenBrace && (TYPE_PREFIX_TOKENS.has(lastSigToken) || isArrowReturnTypeArrow)) {
          typeBraceDepth = 1;
          pushToken(ch);
          continue;
        }
        seenOpenBrace = true;
        inReturnType = false;
        braceDepth++;
        pushToken(ch);
        continue;
      }

      if (ch === '}') {
        if (parenDepth > 0 || (opts.expectParenHeader && !seenParamClose)) {
          pushToken(ch);
          continue;
        }
        if (braceDepth > 0) {
          braceDepth--;
          if (seenOpenBrace && braceDepth === 0) {
            return i + 1;
          }
        }
        pushToken(ch);
        continue;
      }

      if (ch === ';' && !seenOpenBrace && braceDepth === 0 && parenDepth === 0) {
        return i + 1;
      }

      if (!/\s/.test(ch)) {
        pushToken(ch);
      }
    }

    if (!seenOpenBrace && braceDepth === 0 && parenDepth === 0 && typeBraceDepth === 0 && !inBlockComment && !quote) {
      if (opts.expectParenHeader && !seenParamClose) {
        continue;
      }
      const trimmed = line.trim();
      const nextLine = lines[i + 1]?.trim() ?? '';
      const continues = lineRequiresContinuation(trimmed, nextLine) || nextLine.startsWith('{');
      if (!continues && (i > startIdx || !trimmed.endsWith('{'))) {
        return i + 1;
      }
    }
  }

  return lines.length;
}

function getIndentWidth(line: string): number {
  let count = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === ' ') count++;
    else if (ch === '\t') count += 4;
    else break;
  }
  return count;
}

function findPythonBlockEnd(lines: string[], startIdx: number, baseIndent: number): number {
  let headerIdx = startIdx;
  let parenDepth = 0;
  let foundColon = false;

  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i]!;
    let quote: '"' | "'" | null = null;
    for (let c = 0; c < line.length; c++) {
      const ch = line[c]!;
      if (quote) {
        if (ch === '\\') {
          c++;
          continue;
        }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '#') break;
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (ch === '(' || ch === '[' || ch === '{') parenDepth++;
      else if ((ch === ')' || ch === ']' || ch === '}') && parenDepth > 0) parenDepth--;
      else if (ch === ':' && parenDepth === 0) {
        foundColon = true;
      }
    }
    headerIdx = i;
    if (foundColon && parenDepth === 0) break;
  }

  let lastNonEmpty = headerIdx + 1;
  for (let i = headerIdx + 1; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = getIndentWidth(lines[i]!);
    if (indent <= baseIndent) {
      return lastNonEmpty;
    }
    lastNonEmpty = i + 1;
  }
  return lastNonEmpty;
}

function parsePythonOutline(lines: string[]): OutlineEntry[] {
  const entries: OutlineEntry[] = [];
  const classStack: Array<{ indent: number; endLine: number }> = [];

  let i = 0;
  while (i < lines.length) {
    const lineNum = i + 1;
    while (classStack.length > 0 && lineNum > classStack[classStack.length - 1]!.endLine) {
      classStack.pop();
    }

    const line = lines[i]!;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      i++;
      continue;
    }

    const indent = getIndentWidth(line);
    const classMatch = /^class\s+([A-Za-z_][A-Za-z0-9_]*)\s*(\([^)]*\))?/.exec(trimmed);
    if (classMatch) {
      const endLine = findPythonBlockEnd(lines, i, indent);
      entries.push({
        kind: 'class',
        name: `${classMatch[1]}${classMatch[2] ?? ''}`,
        startLine: lineNum,
        endLine,
        depth: classStack.length,
      });
      classStack.push({ indent, endLine });
      i++;
      continue;
    }

    const defMatch = /^(async\s+def|def)\s+([A-Za-z_][A-Za-z0-9_]*)\s*(\([^)]*\))?/.exec(trimmed);
    if (defMatch) {
      const endLine = findPythonBlockEnd(lines, i, indent);
      const isMethod = classStack.length > 0 && indent > classStack[classStack.length - 1]!.indent;
      entries.push({
        kind: isMethod ? `method (${defMatch[1]})` : defMatch[1]!,
        name: `${defMatch[2]}${defMatch[3] ?? '(...)'}`,
        startLine: lineNum,
        endLine,
        depth: isMethod ? classStack.length : 0,
      });
      i = endLine;
      continue;
    }

    i++;
  }

  return entries;
}

function parseGoOutline(lines: string[]): OutlineEntry[] {
  const entries: OutlineEntry[] = [];
  let i = 0;
  while (i < lines.length) {
    const trimmed = lines[i]!.trim();
    const funcMatch = /^func\s+(?:(\([^)]+\))\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[[^\]]*\])?\s*(\([^)]*\))/.exec(trimmed);
    if (funcMatch) {
      const endLine = findBraceBlockEnd(lines, i, { backtickStrings: true, expectParenHeader: true });
      const recv = funcMatch[1] ? `${funcMatch[1]} ` : '';
      entries.push({
        kind: funcMatch[1] ? 'method' : 'func',
        name: `${recv}${funcMatch[2]}${funcMatch[3]!}`,
        startLine: i + 1,
        endLine,
        depth: 0,
      });
      i = endLine;
      continue;
    }

    const typeMatch = /^type\s+([A-Za-z_][A-Za-z0-9_]*)\s+(struct|interface)\b/.exec(trimmed);
    if (typeMatch) {
      const endLine = findBraceBlockEnd(lines, i, { backtickStrings: true });
      entries.push({
        kind: `type ${typeMatch[2]}`,
        name: typeMatch[1]!,
        startLine: i + 1,
        endLine,
        depth: 0,
      });
      i = endLine;
      continue;
    }

    i++;
  }
  return entries;
}

function parseRustOutline(lines: string[]): OutlineEntry[] {
  const entries: OutlineEntry[] = [];
  const containerEndStack: number[] = [];

  let i = 0;
  while (i < lines.length) {
    const lineNum = i + 1;
    while (containerEndStack.length > 0 && lineNum > containerEndStack[containerEndStack.length - 1]!) {
      containerEndStack.pop();
    }

    const trimmed = lines[i]!.trim();
    if (!trimmed || trimmed.startsWith('//')) {
      i++;
      continue;
    }

    const depth = containerEndStack.length;
    const fnMatch = /^(?:pub(?:\s*\([^)]+\))?\s+)?(?:default\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+(?:"[^"]+"\s+)?)?fn\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:<[^>]*>)?\s*(\([^)]*\))?/.exec(trimmed);
    if (fnMatch) {
      const endLine = findBraceBlockEnd(lines, i, { expectParenHeader: true });
      entries.push({
        kind: depth > 0 ? 'method' : 'fn',
        name: `${fnMatch[1]}${fnMatch[2] ?? '()'}`,
        startLine: lineNum,
        endLine,
        depth,
      });
      i = endLine;
      continue;
    }

    const blockMatch = /^(?:pub(?:\s*\([^)]+\))?\s+)?(?:unsafe\s+)?(struct|enum|trait|impl|mod)\s+([^{;]+)/.exec(trimmed);
    if (blockMatch) {
      const kind = blockMatch[1]!;
      const name = blockMatch[2]!.trim().replace(/\s*\{.*$/, '');
      const endLine = findBraceBlockEnd(lines, i);
      entries.push({
        kind,
        name,
        startLine: lineNum,
        endLine,
        depth,
      });
      if ((kind === 'impl' || kind === 'trait' || kind === 'mod') && endLine > lineNum) {
        containerEndStack.push(endLine);
        i++;
      } else {
        i = endLine;
      }
      continue;
    }

    i++;
  }
  return entries;
}

function parseJavaCsharpPhpOutline(lines: string[], isPhp: boolean): OutlineEntry[] {
  const entries: OutlineEntry[] = [];
  const containerEndStack: number[] = [];

  let i = 0;
  while (i < lines.length) {
    const lineNum = i + 1;
    while (containerEndStack.length > 0 && lineNum > containerEndStack[containerEndStack.length - 1]!) {
      containerEndStack.pop();
    }

    const trimmed = lines[i]!.trim();
    if (!trimmed || trimmed.startsWith('//') || (isPhp && trimmed.startsWith('#'))) {
      i++;
      continue;
    }

    const depth = containerEndStack.length;
    const typeMatch = /^(?:(?:public|private|protected|internal|abstract|final|sealed|static|partial|readonly)\s+)*(class|interface|enum|trait|struct|record)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(trimmed);
    if (typeMatch) {
      const endLine = findBraceBlockEnd(lines, i, { hashComments: isPhp });
      entries.push({
        kind: typeMatch[1]!,
        name: typeMatch[2]!,
        startLine: lineNum,
        endLine,
        depth,
      });
      containerEndStack.push(endLine);
      i++;
      continue;
    }

    if (isPhp) {
      const phpFn = /^(?:(?:public|private|protected|static|final|abstract)\s+)*function\s+&?\s*([A-Za-z_][A-Za-z0-9_]*)\s*(\([^)]*\))/.exec(trimmed);
      if (phpFn) {
        const endLine = findBraceBlockEnd(lines, i, { hashComments: true, expectParenHeader: true });
        entries.push({
          kind: depth > 0 ? 'method' : 'function',
          name: `${phpFn[1]}${phpFn[2]!}`,
          startLine: lineNum,
          endLine,
          depth,
        });
        i = endLine;
        continue;
      }
    } else if (depth > 0) {
      const methodMatch = /^(?:(?:public|private|protected|internal|static|final|abstract|override|virtual|async|synchronized|extern)\s+)*(?:[A-Za-z_][A-Za-z0-9_<>\[\],\s.?]*\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*(\([^)]*\))\s*(?:throws\s+[^{;]+)?(?:\{|;)/.exec(trimmed);
      if (methodMatch) {
        const name = methodMatch[1]!;
        if (!['if', 'for', 'foreach', 'while', 'switch', 'catch', 'using', 'lock', 'return'].includes(name)) {
          const endLine = findBraceBlockEnd(lines, i, { expectParenHeader: true });
          entries.push({
            kind: 'method',
            name: `${name}${methodMatch[2]!}`,
            startLine: lineNum,
            endLine,
            depth,
          });
          i = endLine;
          continue;
        }
      }
    }

    i++;
  }
  return entries;
}

function parseMarkdownOutline(lines: string[]): OutlineEntry[] {
  const headings: Array<{ level: number; title: string; startLine: number }> = [];
  let fenceChar = '';
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (!fenceChar) {
        fenceChar = marker[0]!;
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        fenceChar = '';
        fenceLen = 0;
      }
      continue;
    }

    if (fenceChar) continue;

    const headingMatch = /^(#{1,6})\s+(.+?)\s*#*$/.exec(trimmed);
    if (headingMatch) {
      headings.push({
        level: headingMatch[1]!.length,
        title: headingMatch[2]!,
        startLine: i + 1,
      });
    }
  }

  return headings.map((h, idx) => {
    let endLine = lines.length;
    for (let j = idx + 1; j < headings.length; j++) {
      if (headings[j]!.level <= h.level) {
        endLine = headings[j]!.startLine - 1;
        break;
      }
    }
    while (endLine > h.startLine && lines[endLine - 1]?.trim() === '') {
      endLine--;
    }
    return {
      kind: `h${h.level}`,
      name: h.title,
      startLine: h.startLine,
      endLine,
      depth: Math.max(0, h.level - 1),
    };
  });
}

function parseJsonOutline(text: string, lines: string[]): OutlineEntry[] {
  const entries: OutlineEntry[] = [];
  let braceDepth = 0;
  let bracketDepth = 0;
  let inString = false;
  let escaped = false;
  let stringStartLine = 1;
  let currentString = '';
  let pendingKey: { name: string; startLine: number } | null = null;
  let expectingValue = false;
  let lineNum = 1;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '\n') {
      lineNum++;
    }

    if (inString) {
      if (escaped) {
        currentString += ch;
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inString = false;
        if (braceDepth === 1 && bracketDepth === 0 && !expectingValue) {
          // Peek ahead past whitespace for `:`
          let j = i + 1;
          while (j < text.length && /\s/.test(text[j]!)) j++;
          if (text[j] === ':') {
            pendingKey = { name: currentString, startLine: stringStartLine };
          }
        }
        continue;
      }
      currentString += ch;
      continue;
    }

    if (ch === '"') {
      inString = true;
      currentString = '';
      stringStartLine = lineNum;
      continue;
    }

    if (ch === ':' && braceDepth === 1 && bracketDepth === 0 && pendingKey) {
      expectingValue = true;
      continue;
    }

    if (ch === '{') {
      braceDepth++;
      continue;
    }
    if (ch === '}') {
      if (braceDepth === 1 && bracketDepth === 0 && pendingKey) {
        let endLine = lineNum;
        if (endLine > pendingKey.startLine && lines[endLine - 1]?.trim() === '}') {
          // If closing brace is on its own line, span up to previous non-empty line or closing line.
          endLine = Math.max(pendingKey.startLine, endLine - 1);
        }
        entries.push({
          kind: 'key',
          name: pendingKey.name,
          startLine: pendingKey.startLine,
          endLine,
          depth: 0,
        });
        pendingKey = null;
        expectingValue = false;
      }
      if (braceDepth > 0) braceDepth--;
      continue;
    }

    if (ch === '[') {
      bracketDepth++;
      continue;
    }
    if (ch === ']') {
      if (bracketDepth > 0) bracketDepth--;
      continue;
    }

    if (ch === ',' && braceDepth === 1 && bracketDepth === 0 && pendingKey) {
      entries.push({
        kind: 'key',
        name: pendingKey.name,
        startLine: pendingKey.startLine,
        endLine: lineNum,
        depth: 0,
      });
      pendingKey = null;
      expectingValue = false;
    }
  }

  return entries;
}

function parseYamlOutline(lines: string[]): OutlineEntry[] {
  const keys: Array<{ name: string; startLine: number }> = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line || /^\s/.test(line)) continue;
    const trimmed = line.trim();
    if (trimmed.startsWith('#') || trimmed === '---' || trimmed === '...') continue;
    const match = /^(['"]?)([A-Za-z0-9_./-]+)\1\s*:/.exec(line);
    if (match) {
      keys.push({ name: match[2]!, startLine: i + 1 });
    }
  }

  return keys.map((k, idx) => {
    let endLine = idx + 1 < keys.length ? keys[idx + 1]!.startLine - 1 : lines.length;
    while (endLine > k.startLine) {
      const t = lines[endLine - 1]?.trim() ?? '';
      if (t && !t.startsWith('#') && t !== '---' && t !== '...') break;
      endLine--;
    }
    return {
      kind: 'key',
      name: k.name,
      startLine: k.startLine,
      endLine,
      depth: 0,
    };
  });
}

function parseCssOutline(lines: string[]): OutlineEntry[] {
  const entries: OutlineEntry[] = [];
  let i = 0;
  while (i < lines.length) {
    const trimmed = lines[i]!.trim();
    if (!trimmed || trimmed.startsWith('/*') || trimmed.startsWith('*') || trimmed.startsWith('//')) {
      i++;
      continue;
    }
    if (trimmed.includes('{')) {
      const selector = trimmed.slice(0, trimmed.indexOf('{')).trim();
      if (selector) {
        const endLine = findBraceBlockEnd(lines, i);
        const kind = selector.startsWith('@') ? 'at-rule' : 'rule';
        entries.push({
          kind,
          name: selector,
          startLine: i + 1,
          endLine,
          depth: 0,
        });
        i = endLine;
        continue;
      }
    }
    i++;
  }
  return entries;
}

const HTML_LANDMARKS = new Set([
  'head',
  'body',
  'header',
  'nav',
  'main',
  'section',
  'article',
  'aside',
  'footer',
  'form',
  'table',
  'script',
  'style',
]);

function parseHtmlOutline(lines: string[]): OutlineEntry[] {
  const entries: OutlineEntry[] = [];
  const stack: Array<{ tag: string; name: string; startLine: number; depth: number }> = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const openRe = /<([a-zA-Z][a-zA-Z0-9-]*)([^>]*)>/g;
    let m: RegExpExecArray | null;
    while ((m = openRe.exec(line)) !== null) {
      const tag = m[1]!.toLowerCase();
      const attrs = m[2] ?? '';
      if (attrs.trimEnd().endsWith('/')) continue;
      const idMatch = /\bid\s*=\s*["']([^"']+)["']/.exec(attrs);
      if (HTML_LANDMARKS.has(tag) || idMatch) {
        const label = idMatch ? `<${tag}#${idMatch[1]}>` : `<${tag}>`;
        const closeSameLine = new RegExp(`</${tag}\\s*>`, 'i').test(line.slice(m.index + m[0].length));
        if (closeSameLine) {
          entries.push({
            kind: 'element',
            name: label,
            startLine: i + 1,
            endLine: i + 1,
            depth: stack.length,
          });
        } else {
          stack.push({ tag, name: label, startLine: i + 1, depth: stack.length });
        }
      }
    }

    const closeRe = /<\/([a-zA-Z][a-zA-Z0-9-]*)\s*>/g;
    let cm: RegExpExecArray | null;
    while ((cm = closeRe.exec(line)) !== null) {
      const closeTag = cm[1]!.toLowerCase();
      for (let s = stack.length - 1; s >= 0; s--) {
        if (stack[s]!.tag === closeTag) {
          const item = stack.splice(s, 1)[0]!;
          entries.push({
            kind: 'element',
            name: item.name,
            startLine: item.startLine,
            endLine: i + 1,
            depth: item.depth,
          });
          break;
        }
      }
    }
  }

  for (const unclosed of stack) {
    entries.push({
      kind: 'element',
      name: unclosed.name,
      startLine: unclosed.startLine,
      endLine: lines.length,
      depth: unclosed.depth,
    });
  }

  entries.sort((a, b) => a.startLine - b.startLine || a.depth - b.depth);
  return entries;
}

const UNKNOWN_LANG = 'unknown';

function detectLanguageAndParse(filePath: string, text: string, lines: string[]): { lang: string; entries: OutlineEntry[] } {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.ts':
    case '.tsx':
    case '.mts':
    case '.cts':
      return { lang: 'typescript', entries: parseTsJsOutline(text, ext) };
    case '.js':
    case '.jsx':
    case '.mjs':
    case '.cjs':
      return { lang: 'javascript', entries: parseTsJsOutline(text, ext) };
    case '.py':
    case '.pyw':
      return { lang: 'python', entries: parsePythonOutline(lines) };
    case '.go':
      return { lang: 'go', entries: parseGoOutline(lines) };
    case '.rs':
      return { lang: 'rust', entries: parseRustOutline(lines) };
    case '.java':
      return { lang: 'java', entries: parseJavaCsharpPhpOutline(lines, false) };
    case '.cs':
      return { lang: 'csharp', entries: parseJavaCsharpPhpOutline(lines, false) };
    case '.php':
      return { lang: 'php', entries: parseJavaCsharpPhpOutline(lines, true) };
    case '.md':
    case '.mdx':
    case '.markdown':
      return { lang: 'markdown', entries: parseMarkdownOutline(lines) };
    case '.json':
    case '.jsonc':
      return { lang: 'json', entries: parseJsonOutline(text, lines) };
    case '.yml':
    case '.yaml':
      return { lang: 'yaml', entries: parseYamlOutline(lines) };
    case '.css':
    case '.scss':
    case '.less':
      return { lang: 'css', entries: parseCssOutline(lines) };
    case '.html':
    case '.htm':
      return { lang: 'html', entries: parseHtmlOutline(lines) };
    default:
      return { lang: UNKNOWN_LANG, entries: [] };
  }
}

/**
 * Parse structural symbol/section outlines for a single file.
 */
export function parseFileOutline(filePath: string, text: string, lines: string[]): ParsedOutline {
  return detectLanguageAndParse(filePath, text, lines);
}

export const outlineTool: McpToolDefinition = {
  name: 'batch_outline',
  description:
    'Extract structural symbol/section outlines with 1-based [start-end] line ranges for 1 to 40 files.',
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  inputSchema: {
    type: 'object',
    properties: {
      cwd: { type: 'string', description: 'Optional workspace-relative or workspace-contained directory' },
      paths: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_PATHS,
        items: { type: 'string' },
        description: '1..40 relative file paths',
      },
      path: { type: 'string', description: 'Relative path shorthand for paths: [path]' },
      maxChars: { type: 'number', description: 'Optional character budget (200..32000, default 8000)' },
    },
  },

  async handler(
    args: Record<string, unknown>,
    defaultCwd: string,
    context?: ToolHandlerContext,
  ): Promise<ToolCallResult> {
    if (args.paths !== undefined && !Array.isArray(args.paths) && typeof args.paths !== 'string') {
      return { content: [{ type: 'text', text: 'paths must be an array of strings or a string' }], isError: true };
    }

    let rawPaths: unknown[] | null = null;
    if (Array.isArray(args.paths)) {
      rawPaths = args.paths;
    } else if (typeof args.paths === 'string') {
      rawPaths = [args.paths];
    } else if (typeof args.path === 'string') {
      rawPaths = [args.path];
    } else if (Array.isArray(args.files)) {
      rawPaths = args.files;
    }

    if (!rawPaths || rawPaths.length < 1 || rawPaths.length > MAX_PATHS) {
      return {
        content: [{ type: 'text', text: `Provide paths (1..${MAX_PATHS} file paths) or path` }],
        isError: true,
      };
    }

    const candidatePaths = rawPaths.filter((p): p is string => typeof p === 'string');
    const rootRes = resolveRootCwd(args.cwd, defaultCwd, {
      multiWorkspace: context?.multiWorkspace,
      candidatePaths,
    });
    if (!rootRes.ok) {
      return { content: [{ type: 'text', text: rootRes.error }], isError: true };
    }
    const targetCwd = rootRes.cwd;

    let hasFileError = false;
    const sections: string[] = [];

    for (const rawPath of rawPaths) {
      if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
        hasFileError = true;
        sections.push('=== invalid path ===\n[error] Path must be a non-empty string');
        continue;
      }

      const safePath = resolveSafePath(targetCwd, rawPath);
      if (!safePath.ok) {
        hasFileError = true;
        sections.push(`=== ${rawPath} ===\n[error] ${safePath.error}`);
        continue;
      }

      const absPath = safePath.resolved;
      const relPath = safePath.relative;

      if (!fs.existsSync(absPath)) {
        hasFileError = true;
        sections.push(`=== ${relPath} ===\n[error] File not found`);
        continue;
      }

      const stat = fs.statSync(absPath);
      if (!stat.isFile()) {
        hasFileError = true;
        sections.push(`=== ${relPath} ===\n[error] Not a regular file`);
        continue;
      }

      if (stat.size > MAX_OUTLINE_FILE_BYTES) {
        sections.push(`=== ${relPath} ===\n[skipped: file exceeds ${MAX_OUTLINE_FILE_BYTES} bytes]`);
        continue;
      }

      const buf = fs.readFileSync(absPath);
      if (isBinaryBuffer(buf)) {
        sections.push(`=== ${relPath} ===\n[binary file skipped (${stat.size} bytes)]`);
        continue;
      }

      const text = buf.toString('utf8');
      const lines = buf.length === 0 ? [] : text.split(/\r?\n/);
      const { lang, entries } = detectLanguageAndParse(absPath, text, lines);
      const header = `=== ${relPath} (${lines.length} lines, ${lang}) ===`;

      if (lang === UNKNOWN_LANG) {
        const ext = path.extname(absPath) || '(no extension)';
        sections.push(`${header}\n(unsupported file type: no outline parser for ${ext}; use batch_read instead)`);
        continue;
      }

      const visibleEntries = entries.filter((e) => e.kind !== 'anonymous' && e.kind !== 'ambiguous');
      if (visibleEntries.length === 0) {
        sections.push(`${header}\n(no symbols found)`);
        continue;
      }

      const visibleStack: OutlineEntry[] = [];
      const formatted = visibleEntries.map((e) => {
        while (
          visibleStack.length > 0
          && (visibleStack[visibleStack.length - 1]!.depth >= e.depth
            || visibleStack[visibleStack.length - 1]!.endLine < e.startLine)
        ) {
          visibleStack.pop();
        }
        const pad = '  '.repeat(visibleStack.length);
        visibleStack.push(e);
        return `${pad}${e.kind} ${e.name} [${e.startLine}-${e.endLine}]`;
      });
      sections.push(`${header}\n${formatted.join('\n')}`);
    }

    const maxChars = clampMaxChars(typeof args.maxChars === 'number' ? args.maxChars : undefined);
    const capped = capOutput(sections.join('\n\n'), maxChars);
    return {
      content: [{ type: 'text', text: capped.text }],
      ...(hasFileError ? { isError: true } : {}),
    };
  },
};
