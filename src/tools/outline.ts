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
  const stack: Array<{ depth: number; name: string }> = [];
  const qualified: IndexedOutlineSymbol[] = [];

  for (const entry of entries) {
    while (stack.length > 0 && stack[stack.length - 1]!.depth >= entry.depth) {
      stack.pop();
    }
    const parent = stack[stack.length - 1];
    if (entry.kind === 'anonymous' || (entry.kind === 'ambiguous' && !entry.name)) {
      qualified.push({ entry, baseName: '', qualifiedName: '' });
      stack.push({ depth: entry.depth, name: parent?.name ?? '' });
      continue;
    }
    const baseName = extractOutlineBaseName(entry.name);
    const qualifiedName = parent?.name ? `${parent.name}.${baseName}` : baseName;
    qualified.push({ entry, baseName, qualifiedName });
    stack.push({ depth: entry.depth, name: qualifiedName });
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
const CONTROL_FLOW_KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'throw', 'new', 'super', 'with']);
const CONTROL_HEADER_KEYWORDS = new Set(['if', 'while', 'for', 'switch', 'catch', 'with']);
const REGEX_PREFIX_KEYWORDS = new Set([
  'return', 'throw', 'case', 'yield', 'await', 'else', 'do',
  'typeof', 'void', 'delete', 'in', 'instanceof', 'of', 'new',
]);
const RETURN_TYPE_PREFIX_KEYWORDS = new Set([
  'is', 'asserts', 'readonly', 'keyof', 'typeof', 'infer', 'extends', 'new', 'unique',
]);
const MAX_ARROW_HEADER_LINES = 64;

const TS_FUNCTION_PREFIX_RE = /^(?:export\s+(?:default\s+)?)?(?:async\s+)?function\b\s*(\*?)\s*([A-Za-z_$][A-Za-z0-9_$]*)/;
const TS_METHOD_PREFIX_RE = /^(?:(?:public|private|protected|static|readonly|override|abstract|async|get|set)\s+)*(\*?)\s*([A-Za-z_$#][A-Za-z0-9_$]*)/;
const TS_TYPE_PREFIX_RE = /^(?:export\s+)?type\s+([A-Za-z_$][A-Za-z0-9_$]*)/;
const TS_CLASS_PREFIX_RE = /^(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)/;
const TS_CLASS_FIELD_RE = /^(?:(?:public|private|protected|static|readonly|override|declare|accessor)\s+)*([A-Za-z_$#][A-Za-z0-9_$]*)(?:\s*[?!])?(?=\s*[:=])/;
const TS_INLINE_FUNCTION_RE = /(?<![.\w$])function\b(?:\s*\*)?(?:\s+[A-Za-z_$][\w$]*)?\s*(?:<|\()/;
const TS_CONTINUATION_TAIL_KEYWORDS = new Set(['else', 'catch', 'finally', 'while']);
const NON_METHOD_HEADER_KEYWORDS = new Set([
  'return', 'throw', 'case', 'yield', 'await', 'else', 'do', 'typeof', 'void',
  'delete', 'in', 'instanceof', 'of', 'new', 'async', 'if', 'while', 'for', 'switch', 'catch', 'with',
]);

interface TsJsBlockScanOptions {
  expectParenHeader?: boolean;
  skipHeaderGenerics?: boolean;
  isArrowFunction?: boolean;
  expectConciseBodyStart?: boolean;
  braceBodyAllowed?: boolean;
  stopAtExpressionBoundary?: boolean;
  startCol?: number;
}

interface TsJsBlockScanResult {
  endLine: number;
  endCol: number;
  bodyOpenLine: number;
  bodyOpenCol: number;
  arrowLine: number;
  arrowCol: number;
}

interface MaskedTsJsFile {
  codeLines: string[];
  openTemplateAtEnd: boolean[];
}

interface LineSegment {
  text: string;
  startCol: number;
}

interface SegmentDeclaration {
  name: string;
  kind: 'class' | 'callable';
  hasParen: boolean;
  isArrow: boolean;
}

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

function findBalancedClose(text: string, openIdx: number, openCh: string, closeCh: string): number {
  let depth = 0;
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i]!;
    if (openCh === '<' && ch === '=' && text[i + 1] === '>') {
      i++;
      continue;
    }
    if (ch === openCh) {
      depth++;
    } else if (ch === closeCh) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Match a TS/JS declaration prefix followed by optional nested/multiline `<...>` generics and a
 * required delimiter (`(` for functions/methods, `=` for type aliases).
 */
function matchDeclarationWithGenerics(
  codeLines: string[],
  startIdx: number,
  prefixRe: RegExp,
  nameGroup: number,
  followChar: '(' | '=',
): { name: string; openParenOnStartLine: number } | null {
  const firstLine = codeLines[startIdx]!;
  const trimmed = firstLine.trim();
  const match = prefixRe.exec(trimmed);
  if (!match) return null;
  const name = match[nameGroup]!;

  const lineOffset = firstLine.indexOf(trimmed);
  const afterMatchOnFirst = trimmed.slice(match[0].length);
  const afterTrimmed = afterMatchOnFirst.trimStart();

  if (!afterTrimmed.startsWith('<')) {
    if (followChar === '(') {
      if (!afterTrimmed.startsWith('(')) return null;
      const openCol = lineOffset + match[0].length + afterMatchOnFirst.indexOf('(');
      return { name, openParenOnStartLine: openCol };
    }
    if (!afterTrimmed.startsWith('=') || afterTrimmed.startsWith('==') || afterTrimmed.startsWith('=>')) {
      return null;
    }
    return { name, openParenOnStartLine: -1 };
  }

  const limit = Math.min(codeLines.length, startIdx + MAX_ARROW_HEADER_LINES);
  const joined = [afterMatchOnFirst, ...codeLines.slice(startIdx + 1, limit)].join('\n');
  const angleStart = joined.indexOf('<');
  const angleEnd = findBalancedClose(joined, angleStart, '<', '>');
  if (angleEnd < 0) return null;

  const rest = joined.slice(angleEnd + 1);
  const restTrimmed = rest.trimStart();
  if (followChar === '(') {
    if (!restTrimmed.startsWith('(')) return null;
    const parenPos = angleEnd + 1 + rest.indexOf('(');
    const onFirstLine = parenPos < afterMatchOnFirst.length;
    return {
      name,
      openParenOnStartLine: onFirstLine ? lineOffset + match[0].length + parenPos : -1,
    };
  }
  if (!restTrimmed.startsWith('=') || restTrimmed.startsWith('==') || restTrimmed.startsWith('=>')) {
    return null;
  }
  return { name, openParenOnStartLine: -1 };
}

function parseArrowHeader(maskedHeader: string): { isArrow: boolean; hasParenHeader: boolean } {
  let header = maskedHeader.trimStart().replace(/^async\b\s*/, '');
  if (header.startsWith('<')) {
    const genericEnd = findBalancedClose(header, 0, '<', '>');
    if (genericEnd < 0) return { isArrow: false, hasParenHeader: false };
    header = header.slice(genericEnd + 1).trimStart();
  }
  if (!header.startsWith('(')) {
    return { isArrow: /^[A-Za-z_$][\w$]*\s*=>/.test(header), hasParenHeader: false };
  }
  const parenEnd = findBalancedClose(header, 0, '(', ')');
  if (parenEnd < 0) return { isArrow: false, hasParenHeader: false };
  const suffix = header.slice(parenEnd + 1).trimStart();
  if (suffix.startsWith('=>')) return { isArrow: true, hasParenHeader: true };
  if (!suffix.startsWith(':')) return { isArrow: false, hasParenHeader: false };

  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  let angleDepth = 0;
  for (let i = 1; i < suffix.length; i++) {
    const ch = suffix[i]!;
    const next = suffix[i + 1] ?? '';
    const prev = suffix[i - 1] ?? '';
    if (ch === '=' && next === '>') {
      if (parenDepth === 0 && braceDepth === 0 && bracketDepth === 0 && angleDepth === 0) {
        return { isArrow: true, hasParenHeader: true };
      }
      i++;
      continue;
    }
    if (ch === '(') parenDepth++;
    else if (ch === ')' && parenDepth > 0) parenDepth--;
    else if (ch === '{') braceDepth++;
    else if (ch === '}' && braceDepth > 0) braceDepth--;
    else if (ch === '[') bracketDepth++;
    else if (ch === ']' && bracketDepth > 0) bracketDepth--;
    else if (ch === '<') angleDepth++;
    else if (ch === '>' && angleDepth > 0) angleDepth--;
    else if (
      parenDepth === 0 && braceDepth === 0 && bracketDepth === 0 && angleDepth === 0
      && (ch === ';' || (ch === '=' && next !== '=' && prev !== '!' && prev !== '<' && prev !== '>' && prev !== '='))
    ) {
      return { isArrow: false, hasParenHeader: false };
    }
  }
  return { isArrow: false, hasParenHeader: false };
}

function collectArrowHeaderText(codeLines: string[], startIdx: number, rhsTrimmed: string): string {
  const canStartCallable = (text: string): boolean =>
    /^(?:async\b|[<(]|function\b|[A-Za-z_$][\w$]*\s*(?:=>|$))/.test(text);

  if (rhsTrimmed.length > 0 && !canStartCallable(rhsTrimmed)) {
    return rhsTrimmed;
  }
  const chunks = [rhsTrimmed];
  const limit = Math.min(codeLines.length, startIdx + MAX_ARROW_HEADER_LINES);
  let sawFirstToken = rhsTrimmed.length > 0;
  for (let j = startIdx + 1; j < limit; j++) {
    const joined = chunks.join('\n');
    if (sawFirstToken && parseArrowHeader(joined).isArrow) return joined;
    const nextLine = codeLines[j]!;
    const nextTrimmed = nextLine.trim();
    if (!nextTrimmed) {
      chunks.push('');
      continue;
    }
    if (!sawFirstToken) {
      sawFirstToken = true;
      if (!canStartCallable(nextTrimmed)) return nextTrimmed;
    }
    chunks.push(nextLine);
    const candidate = chunks.join('\n');
    if (parseArrowHeader(candidate).isArrow || /^(?:async\s+)?function\b/.test(candidate.trimStart())) {
      return candidate;
    }
  }
  return chunks.join('\n');
}

/**
 * Single cross-line TS/JS lexical pass that masks comment, string, template-text, and regex
 * contents to spaces while preserving exact 1:1 line/column offsets, literal delimiters,
 * and `${...}` template interpolation code (masked as ` (` .. `)` so interpolations never
 * trip brace block tracking).
 */
function maskTsJsLines(lines: string[]): MaskedTsJsFile {
  let blockComment = false;
  let quote: '"' | "'" | '`' | null = null;
  const templateBraceStack: number[] = [];
  let canEndExpression = false;
  let lastWord = '';
  let lastWordAfterDot = false;
  let lastNonSpaceWasDot = false;
  const parenControlStack: boolean[] = [];
  const openTemplateAtEnd: boolean[] = [];

  const codeLines = lines.map((line) => {
    let masked = '';
    let regex = false;
    let regexClass = false;
    let endedWithEscape = false;

    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!;
      const next = line[i + 1] ?? '';

      if (blockComment) {
        masked += ' ';
        if (ch === '*' && next === '/') {
          masked += ' ';
          i++;
          blockComment = false;
        }
        continue;
      }

      if (regex) {
        if (ch === '\\') {
          masked += ' ';
          if (i + 1 < line.length) {
            masked += ' ';
            i++;
          }
          continue;
        }
        if (ch === '[') {
          regexClass = true;
          masked += ' ';
          continue;
        }
        if (ch === ']') {
          regexClass = false;
          masked += ' ';
          continue;
        }
        if (ch === '/' && !regexClass) {
          regex = false;
          masked += '\'';
          canEndExpression = true;
          lastWord = '';
          lastWordAfterDot = false;
          lastNonSpaceWasDot = false;
          continue;
        }
        masked += ' ';
        continue;
      }

      if (quote) {
        if (ch === '\\') {
          masked += ' ';
          if (i + 1 < line.length) {
            masked += ' ';
            i++;
          } else {
            endedWithEscape = true;
          }
          continue;
        }
        if (quote === '`' && ch === '$' && next === '{') {
          masked += ' (';
          i++;
          templateBraceStack.push(0);
          quote = null;
          canEndExpression = false;
          lastWord = '';
          lastWordAfterDot = false;
          lastNonSpaceWasDot = false;
          continue;
        }
        if (ch === quote) {
          masked += quote;
          quote = null;
          canEndExpression = true;
          lastWord = '';
          lastWordAfterDot = false;
          lastNonSpaceWasDot = false;
          continue;
        }
        masked += ' ';
        continue;
      }

      if (ch === '/' && next === '/') {
        masked += ' '.repeat(line.length - i);
        break;
      }
      if (ch === '/' && next === '*') {
        masked += '  ';
        i++;
        blockComment = true;
        continue;
      }

      if (templateBraceStack.length > 0) {
        if (ch === '{') {
          templateBraceStack[templateBraceStack.length - 1]!++;
          masked += '{';
          canEndExpression = false;
          lastWord = '';
          lastWordAfterDot = false;
          lastNonSpaceWasDot = false;
          continue;
        }
        if (ch === '}') {
          const top = templateBraceStack[templateBraceStack.length - 1]!;
          if (top === 0) {
            templateBraceStack.pop();
            quote = '`';
            masked += ')';
            continue;
          }
          templateBraceStack[templateBraceStack.length - 1] = top - 1;
          masked += '}';
          canEndExpression = false;
          lastWord = '';
          lastWordAfterDot = false;
          lastNonSpaceWasDot = false;
          continue;
        }
      }

      if (ch === '"' || ch === "'" || ch === '`') {
        quote = ch;
        masked += ch;
        canEndExpression = true;
        lastWord = '';
        lastWordAfterDot = false;
        lastNonSpaceWasDot = false;
        continue;
      }

      if (ch === '/') {
        if (!canEndExpression) {
          regex = true;
          regexClass = false;
          masked += '\'';
          canEndExpression = true;
          lastWord = '';
          lastWordAfterDot = false;
          lastNonSpaceWasDot = false;
          continue;
        }
        masked += '/';
        canEndExpression = false;
        lastWord = '';
        lastWordAfterDot = false;
        lastNonSpaceWasDot = false;
        continue;
      }

      if (/[A-Za-z_$]/.test(ch)) {
        let end = i + 1;
        while (end < line.length && /[A-Za-z0-9_$]/.test(line[end]!)) end++;
        const word = line.slice(i, end);
        masked += word;
        lastWordAfterDot = lastNonSpaceWasDot;
        lastWord = word;
        lastNonSpaceWasDot = false;
        canEndExpression = lastWordAfterDot || !REGEX_PREFIX_KEYWORDS.has(word);
        i = end - 1;
        continue;
      }

      if (/[0-9]/.test(ch)) {
        masked += ch;
        canEndExpression = true;
        lastWord = '';
        lastWordAfterDot = false;
        lastNonSpaceWasDot = false;
        continue;
      }

      if ((ch === '+' || ch === '-') && next === ch) {
        masked += ch + next;
        i++;
        lastWord = '';
        lastWordAfterDot = false;
        lastNonSpaceWasDot = false;
        continue;
      }

      if (ch === '(') {
        parenControlStack.push(!lastWordAfterDot && CONTROL_HEADER_KEYWORDS.has(lastWord));
        masked += '(';
        canEndExpression = false;
        lastWord = '';
        lastWordAfterDot = false;
        lastNonSpaceWasDot = false;
        continue;
      }

      if (ch === ')') {
        const wasControl = parenControlStack.pop() ?? false;
        masked += ')';
        canEndExpression = !wasControl;
        lastWord = '';
        lastWordAfterDot = false;
        lastNonSpaceWasDot = false;
        continue;
      }

      if (ch === ']') {
        masked += ']';
        canEndExpression = true;
        lastWord = '';
        lastWordAfterDot = false;
        lastNonSpaceWasDot = false;
        continue;
      }

      if (ch === '}') {
        masked += '}';
        canEndExpression = false;
        lastWord = '';
        lastWordAfterDot = false;
        lastNonSpaceWasDot = false;
        continue;
      }

      if (ch === '!') {
        masked += '!';
        if (next === '=') canEndExpression = false;
        lastWord = '';
        lastWordAfterDot = false;
        lastNonSpaceWasDot = false;
        continue;
      }

      if (ch === '.') {
        masked += '.';
        canEndExpression = false;
        lastWord = '';
        lastWordAfterDot = false;
        lastNonSpaceWasDot = true;
        continue;
      }

      masked += ch;
      if (!/\s/.test(ch)) {
        canEndExpression = false;
        lastWord = '';
        lastWordAfterDot = false;
        lastNonSpaceWasDot = false;
      }
    }

    if ((quote === '"' || quote === "'") && !endedWithEscape) {
      quote = null;
    }
    openTemplateAtEnd.push(quote === '`');
    return masked;
  });

  return { codeLines, openTemplateAtEnd };
}

function findTsJsBlockEnd(
  maskedFile: MaskedTsJsFile,
  startIdx: number,
  opts: TsJsBlockScanOptions = {},
): TsJsBlockScanResult {
  const { codeLines, openTemplateAtEnd } = maskedFile;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let angleDepth = 0;
  let typeBraceDepth = 0;
  let seenOpenBrace = false;
  let seenParamOpen = false;
  let seenParamClose = !opts.expectParenHeader;
  let inReturnType = false;
  let seenArrow = !opts.isArrowFunction;
  let braceBodyAllowed = opts.braceBodyAllowed ?? true;
  let awaitingArrowBodyFirstToken = !opts.isArrowFunction && Boolean(opts.expectConciseBodyStart);
  const isTypeOnlyScan = Boolean(opts.skipHeaderGenerics && opts.braceBodyAllowed === false);
  let lastToken = '';
  let lastWord = '';
  let lastNonEmptyTrimmed = '';
  let bodyOpenLine = startIdx + 1;
  let bodyOpenCol = -1;
  let arrowLine = startIdx + 1;
  let arrowCol = -1;

  for (let i = startIdx; i < codeLines.length; i++) {
    const line = codeLines[i]!;
    const initialCol = i === startIdx ? (opts.startCol ?? 0) : 0;

    for (let c = initialCol; c < line.length; c++) {
      const ch = line[c]!;
      const next = line[c + 1] ?? '';

      if (/\s/.test(ch)) continue;

      if (awaitingArrowBodyFirstToken) {
        awaitingArrowBodyFirstToken = false;
        if (ch !== '{') {
          braceBodyAllowed = false;
        }
      }

      if (angleDepth > 0) {
        if (ch === '=' && next === '>') {
          c++;
          continue;
        }
        if (ch === '<') angleDepth++;
        else if (ch === '>') angleDepth--;
        continue;
      }

      if (
        ch === '<'
        && ((opts.expectParenHeader && !seenParamOpen) || (opts.skipHeaderGenerics && !seenOpenBrace))
        && !seenOpenBrace
        && parenDepth === 0
        && bracketDepth === 0
        && braceDepth === 0
      ) {
        angleDepth = 1;
        continue;
      }

      if (typeBraceDepth > 0) {
        if (ch === '{') {
          typeBraceDepth++;
        } else if (ch === '}') {
          typeBraceDepth--;
          if (typeBraceDepth === 0) {
            lastToken = '}';
            lastWord = '';
          }
        }
        continue;
      }

      if (ch === '=' && next === '>') {
        if (opts.isArrowFunction && !seenArrow && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
          seenArrow = true;
          inReturnType = false;
          arrowLine = i + 1;
          arrowCol = c;
          awaitingArrowBodyFirstToken = true;
        }
        lastToken = '=>';
        lastWord = '';
        c++;
        continue;
      }

      if (ch === '(') {
        if (opts.expectParenHeader && !seenParamClose && parenDepth === 0 && bracketDepth === 0) {
          seenParamOpen = true;
        }
        parenDepth++;
        lastToken = '(';
        lastWord = '';
        continue;
      }
      if (ch === ')') {
        if (parenDepth === 0) {
          if (opts.stopAtExpressionBoundary && !seenOpenBrace && braceDepth === 0 && bracketDepth === 0) {
            return { endLine: i + 1, endCol: c, bodyOpenLine, bodyOpenCol, arrowLine, arrowCol };
          }
          lastToken = ')';
          lastWord = '';
          continue;
        }
        parenDepth--;
        if (opts.expectParenHeader && seenParamOpen && !seenParamClose && parenDepth === 0 && bracketDepth === 0) {
          seenParamClose = true;
        }
        lastToken = ')';
        lastWord = '';
        continue;
      }

      if (ch === '[') {
        bracketDepth++;
        lastToken = '[';
        lastWord = '';
        continue;
      }
      if (ch === ']') {
        if (bracketDepth === 0) {
          if (opts.stopAtExpressionBoundary && !seenOpenBrace && braceDepth === 0 && parenDepth === 0) {
            return { endLine: i + 1, endCol: c, bodyOpenLine, bodyOpenCol, arrowLine, arrowCol };
          }
          lastToken = ']';
          lastWord = '';
          continue;
        }
        bracketDepth--;
        lastToken = ']';
        lastWord = '';
        continue;
      }

      if (ch === ',' && opts.stopAtExpressionBoundary && !seenOpenBrace && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
        return { endLine: i + 1, endCol: c, bodyOpenLine, bodyOpenCol, arrowLine, arrowCol };
      }

      if (ch === ':' && opts.expectParenHeader && seenParamClose && !seenOpenBrace && parenDepth === 0 && bracketDepth === 0) {
        inReturnType = true;
        lastToken = ':';
        lastWord = '';
        continue;
      }

      if (ch === '{') {
        if (parenDepth > 0 || bracketDepth > 0 || (opts.expectParenHeader && !seenParamClose)) {
          lastToken = '{';
          lastWord = '';
          continue;
        }
        if (opts.isArrowFunction && !seenArrow) {
          typeBraceDepth = 1;
          lastToken = '{';
          lastWord = '';
          continue;
        }
        if (
          opts.expectParenHeader && !opts.isArrowFunction && !seenOpenBrace && inReturnType
          && (TYPE_PREFIX_TOKENS.has(lastToken) || lastToken === '=>' || RETURN_TYPE_PREFIX_KEYWORDS.has(lastWord))
        ) {
          typeBraceDepth = 1;
          lastToken = '{';
          lastWord = '';
          continue;
        }
        if (braceBodyAllowed && !seenOpenBrace) {
          seenOpenBrace = true;
          inReturnType = false;
          bodyOpenLine = i + 1;
          bodyOpenCol = c;
        }
        braceDepth++;
        lastToken = '{';
        lastWord = '';
        continue;
      }

      if (ch === '}') {
        if (parenDepth > 0 || bracketDepth > 0 || (opts.expectParenHeader && !seenParamClose)) {
          lastToken = '}';
          lastWord = '';
          continue;
        }
        if (braceDepth === 0 && opts.stopAtExpressionBoundary && !seenOpenBrace) {
          return { endLine: i + 1, endCol: c, bodyOpenLine, bodyOpenCol, arrowLine, arrowCol };
        }
        if (braceDepth > 0) {
          braceDepth--;
          if (seenOpenBrace && braceDepth === 0) {
            return { endLine: i + 1, endCol: c, bodyOpenLine, bodyOpenCol, arrowLine, arrowCol };
          }
        }
        lastToken = '}';
        lastWord = '';
        continue;
      }

      if (ch === ';' && !seenOpenBrace && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
        return { endLine: i + 1, endCol: c, bodyOpenLine, bodyOpenCol, arrowLine, arrowCol };
      }

      if (/[A-Za-z_$]/.test(ch)) {
        let end = c + 1;
        while (end < line.length && /[A-Za-z0-9_$]/.test(line[end]!)) end++;
        lastWord = line.slice(c, end);
        lastToken = 'word';
        c = end - 1;
        continue;
      }

      lastToken = ch;
      lastWord = '';
    }

    const trimmed = line.trim();
    if (trimmed.length > 0) {
      lastNonEmptyTrimmed = trimmed;
    }

    if (
      !seenOpenBrace
      && braceDepth === 0
      && parenDepth === 0
      && bracketDepth === 0
      && angleDepth === 0
      && typeBraceDepth === 0
      && !openTemplateAtEnd[i]
    ) {
      if ((opts.expectParenHeader && !seenParamClose) || (opts.isArrowFunction && !seenArrow)) {
        continue;
      }
      let nextNonEmpty = '';
      for (let k = i + 1; k < codeLines.length; k++) {
        const candidate = codeLines[k]!.trim();
        if (candidate.length > 0) {
          nextNonEmpty = candidate;
          break;
        }
      }
      if (trimmed.length === 0) {
        if (opts.stopAtExpressionBoundary && /^[)\]},]/.test(nextNonEmpty) && !lineRequiresContinuation(lastNonEmptyTrimmed, '', isTypeOnlyScan)) {
          return { endLine: i + 1, endCol: line.length, bodyOpenLine, bodyOpenCol, arrowLine, arrowCol };
        }
        if (lineRequiresContinuation(lastNonEmptyTrimmed, nextNonEmpty, isTypeOnlyScan) || (braceBodyAllowed && nextNonEmpty.startsWith('{'))) {
          continue;
        }
        return { endLine: i + 1, endCol: line.length, bodyOpenLine, bodyOpenCol, arrowLine, arrowCol };
      }
      if (opts.stopAtExpressionBoundary && /^[)\]},]/.test(nextNonEmpty)) {
        return { endLine: i + 1, endCol: line.length, bodyOpenLine, bodyOpenCol, arrowLine, arrowCol };
      }
      const continues =
        lineRequiresContinuation(trimmed, nextNonEmpty, isTypeOnlyScan)
        || (braceBodyAllowed && nextNonEmpty.startsWith('{'));
      if (!continues && (i > startIdx || !trimmed.endsWith('{'))) {
        return { endLine: i + 1, endCol: line.length, bodyOpenLine, bodyOpenCol, arrowLine, arrowCol };
      }
    }
  }

  return {
    endLine: codeLines.length,
    endCol: (codeLines[codeLines.length - 1] ?? '').length,
    bodyOpenLine,
    bodyOpenCol,
    arrowLine,
    arrowCol,
  };
}

function extractBalancedParamSig(rawLine: string, maskedLine: string, openParenCol: number): string {
  if (openParenCol < 0 || maskedLine[openParenCol] !== '(') return '(...)';
  const closeCol = findBalancedClose(maskedLine, openParenCol, '(', ')');
  return closeCol >= 0 ? rawLine.slice(openParenCol, closeCol + 1) : '(...)';
}

function splitTopLevelLineSegments(maskedLine: string, baseOffset = 0): LineSegment[] {
  const segments: LineSegment[] = [];
  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  let segStart = 0;

  const pushSlice = (from: number, to: number): void => {
    const raw = maskedLine.slice(from, to);
    const trimmed = raw.trim();
    if (!trimmed) return;
    const lead = raw.indexOf(trimmed);
    segments.push({ text: trimmed, startCol: baseOffset + from + lead });
  };

  for (let i = 0; i < maskedLine.length; i++) {
    const ch = maskedLine[i]!;
    if (ch === '(') parenDepth++;
    else if (ch === ')' && parenDepth > 0) parenDepth--;
    else if (ch === '[') bracketDepth++;
    else if (ch === ']' && bracketDepth > 0) bracketDepth--;
    else if (ch === '{') braceDepth++;
    else if (ch === '}') {
      if (braceDepth > 0) braceDepth--;
      if (parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
        const rest = maskedLine.slice(i + 1).trimStart();
        const nextWord = /^([A-Za-z_$][\w$]*)/.exec(rest)?.[1] ?? '';
        if (rest && !/^[;,)\]?:.]/.test(rest) && !TS_CONTINUATION_TAIL_KEYWORDS.has(nextWord)) {
          pushSlice(segStart, i + 1);
          segStart = i + 1;
        }
      }
    } else if (ch === ';' && parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
      pushSlice(segStart, i + 1);
      segStart = i + 1;
    }
  }
  pushSlice(segStart, maskedLine.length);
  return segments;
}

function extractDeclarationInSegment(segment: string, parentKind?: string): SegmentDeclaration | null {
  const cls = TS_CLASS_PREFIX_RE.exec(segment);
  if (cls) {
    return { name: cls[1]!, kind: 'class', hasParen: false, isArrow: false };
  }

  const fn = matchDeclarationWithGenerics([segment], 0, TS_FUNCTION_PREFIX_RE, 2, '(');
  if (fn) {
    return { name: fn.name, kind: 'callable', hasParen: true, isArrow: false };
  }

  const varMatch = /^(?:export\s+(?:default\s+)?)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(segment);
  if (varMatch) {
    const afterName = segment.slice(varMatch[0].length);
    const eqIdx = findTopLevelAssignmentIndex(afterName);
    if (eqIdx !== -1) {
      const rhs = afterName.slice(eqIdx + 1).trimStart();
      const arrow = parseArrowHeader(rhs);
      if (arrow.isArrow) {
        return { name: varMatch[1]!, kind: 'callable', hasParen: arrow.hasParenHeader, isArrow: true };
      }
      if (/^(?:async\s+)?function\b/.test(rhs)) {
        return { name: varMatch[1]!, kind: 'callable', hasParen: true, isArrow: false };
      }
    }
  }

  if (parentKind === 'class') {
    const method = matchDeclarationWithGenerics([segment], 0, TS_METHOD_PREFIX_RE, 2, '(');
    if (method && !CONTROL_FLOW_KEYWORDS.has(method.name)) {
      return { name: method.name, kind: 'callable', hasParen: true, isArrow: false };
    }
    const field = TS_CLASS_FIELD_RE.exec(segment);
    if (field) {
      const afterName = segment.slice(field[0].length);
      const eqIdx = findTopLevelAssignmentIndex(afterName);
      if (eqIdx !== -1) {
        const rhs = afterName.slice(eqIdx + 1).trimStart();
        const arrow = parseArrowHeader(rhs);
        if (arrow.isArrow) {
          return { name: field[1]!, kind: 'callable', hasParen: arrow.hasParenHeader, isArrow: true };
        }
        if (/^(?:async\s+)?function\b/.test(rhs)) {
          return { name: field[1]!, kind: 'callable', hasParen: true, isArrow: false };
        }
      }
    }
  }

  return null;
}

function hasUnmatchedTernaryBeforeColon(beforeColon: string): boolean {
  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  let ternaryDepth = 0;
  for (let k = 0; k < beforeColon.length; k++) {
    const ch = beforeColon[k]!;
    if (ch === '(') parenDepth++;
    else if (ch === ')' && parenDepth > 0) parenDepth--;
    else if (ch === '{') braceDepth++;
    else if (ch === '}' && braceDepth > 0) braceDepth--;
    else if (ch === '[') bracketDepth++;
    else if (ch === ']' && bracketDepth > 0) bracketDepth--;
    else if (parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
      if (ch === '?') {
        const prev = k > 0 ? beforeColon[k - 1]! : '';
        const next = beforeColon[k + 1] ?? '';
        const afterSpace = beforeColon.slice(k + 1).trimStart();
        if (prev !== '?' && next !== '?' && next !== '.' && !afterSpace.startsWith(':')) {
          ternaryDepth++;
        }
      } else if (ch === ':' && ternaryDepth > 0) {
        ternaryDepth--;
      }
    }
  }
  return ternaryDepth > 0;
}

function isReturnTypeHeaderColon(before: string): boolean {
  if (!/\)\s*:\s*$/.test(before)) return false;
  const colonIdx = before.lastIndexOf(':');
  const head = before.slice(0, colonIdx).trimEnd();
  if (hasUnmatchedTernaryBeforeColon(head)) return false;

  const closeParenIdx = head.length - 1;
  if (closeParenIdx < 0 || head[closeParenIdx] !== ')') return false;
  let depth = 0;
  let openParenIdx = -1;
  for (let j = closeParenIdx; j >= 0; j--) {
    if (head[j] === ')') depth++;
    else if (head[j] === '(') {
      depth--;
      if (depth === 0) {
        openParenIdx = j;
        break;
      }
    }
  }
  if (openParenIdx <= 0) return false;

  let left = head.slice(0, openParenIdx).trimEnd();
  if (left.endsWith('>')) {
    let angle = 0;
    let openAngle = -1;
    for (let j = left.length - 1; j >= 0; j--) {
      if (left[j] === '>' && j > 0 && left[j - 1] === '=') {
        j--;
        continue;
      }
      if (left[j] === '>') angle++;
      else if (left[j] === '<') {
        angle--;
        if (angle === 0) {
          openAngle = j;
          break;
        }
      }
    }
    if (openAngle >= 0) left = left.slice(0, openAngle).trimEnd();
  }

  const nameMatch = /([A-Za-z_$#][\w$]*)$/.exec(left);
  if (!nameMatch) return false;
  if (NON_METHOD_HEADER_KEYWORDS.has(nameMatch[1]!)) return false;
  const beforeName = left.slice(0, left.length - nameMatch[1]!.length).trimEnd();
  return !beforeName.endsWith('.');
}

function isTypePositionArrow(maskedLine: string, arrowCol: number): boolean {
  let i = arrowCol - 1;
  while (i >= 0 && /\s/.test(maskedLine[i]!)) i--;
  // Every valid TS function/constructor type `(params) => R` has `)` immediately before `=>`.
  if (i < 0 || maskedLine[i] !== ')') return false;

  let paramStart = -1;
  let parenMatchDepth = 0;
  for (let j = i; j >= 0; j--) {
    if (maskedLine[j] === ')') parenMatchDepth++;
    else if (maskedLine[j] === '(') {
      parenMatchDepth--;
      if (parenMatchDepth === 0) {
        paramStart = j;
        break;
      }
    }
  }
  if (paramStart < 0) return false;

  // Peel optional generic `<...>` and `new` directly preceding function-type parens, plus outer grouping `(`.
  let prefixEnd = paramStart;
  while (prefixEnd > 0) {
    let k = prefixEnd - 1;
    while (k >= 0 && /\s/.test(maskedLine[k]!)) k--;
    if (k < 0) break;

    if (maskedLine[k] === '>') {
      let angle = 0;
      let openAngle = -1;
      for (let j = k; j >= 0; j--) {
        if (maskedLine[j] === '>' && j > 0 && maskedLine[j - 1] === '=') {
          j--;
          continue;
        }
        if (maskedLine[j] === '>') angle++;
        else if (maskedLine[j] === '<') {
          angle--;
          if (angle === 0) {
            openAngle = j;
            break;
          }
        }
      }
      if (openAngle >= 0) {
        const beforeAngle = maskedLine.slice(0, openAngle).trimEnd();
        if (!/[A-Za-z0-9_$)\]]$/.test(beforeAngle) || /(?<![.\w$])(?:as|satisfies|type|interface|extends|new)$/.test(beforeAngle)) {
          prefixEnd = openAngle;
          continue;
        }
      }
      break;
    }

    if (maskedLine[k] === '(') {
      const leftOfParen = maskedLine.slice(0, k).trimEnd();
      const canPeelGrouping =
        !/[A-Za-z0-9_$)\]>]$/.test(leftOfParen)
        || /(?<![.\w$])(?:as|satisfies|type|interface|extends|infer|readonly|keyof|typeof|new)$/.test(leftOfParen);
      if (canPeelGrouping) {
        prefixEnd = k;
        continue;
      }
      break;
    }

    const leftSlice = maskedLine.slice(0, k + 1);
    const ctorPrefix = /(?<![.\w$])(?:abstract\s+)?new$/.exec(leftSlice);
    if (ctorPrefix) {
      prefixEnd = k + 1 - ctorPrefix[0].length;
      continue;
    }
    break;
  }

  const before = maskedLine.slice(0, prefixEnd).trimEnd();
  if (/(?<![.\w$])(?:as|satisfies|type|interface)\s*$/.test(before)) return true;
  if (/[A-Za-z0-9_$]\s*\?\s*:\s*$/.test(before)) return true;
  if (isReturnTypeHeaderColon(before)) return true;
  if (before.endsWith('=>')) {
    const prevArrowCol = before.length - 2;
    if (isTypePositionArrow(maskedLine, prevArrowCol)) return true;
  }

  // `param: (...) => ...` directly inside parentheses (not inside `{ ... }`) is a TS parameter type.
  if (before.endsWith(':')) {
    const stack: Array<'(' | '{'> = [];
    for (let k = 0; k < prefixEnd; k++) {
      const ch = maskedLine[k]!;
      if (ch === '(' || ch === '{') stack.push(ch);
      else if (ch === ')' && stack[stack.length - 1] === '(') stack.pop();
      else if (ch === '}' && stack[stack.length - 1] === '{') stack.pop();
    }
    if (
      stack[stack.length - 1] === '('
      && /(?:^|[(,])\s*(?:(?:public|private|protected|readonly)\s+)*(?:\.\.\.)?(?:[A-Za-z_$][\w$]*|\{[^}]*\}|\[[^\]]*\])\s*\??\s*:\s*$/.test(before)
    ) {
      return true;
    }
  }

  // Check whether `prefixEnd` sits directly inside an unclosed generic `<...>` argument list.
  let angleDepth = 0;
  let braceDepth = 0;
  let parensAfterAngle = 0;
  for (let k = 0; k < prefixEnd; k++) {
    const ch = maskedLine[k]!;
    const prev = k > 0 ? maskedLine[k - 1]! : '';
    const next = maskedLine[k + 1] ?? '';
    if (ch === '=' && next === '>') {
      k++;
      continue;
    }
    if (ch === '{') {
      braceDepth++;
      continue;
    }
    if (ch === '}' && braceDepth > 0) {
      braceDepth--;
      continue;
    }
    if (angleDepth > 0) {
      if (ch === '(') {
        parensAfterAngle++;
        continue;
      }
      if (ch === ')') {
        if (parensAfterAngle > 0) {
          parensAfterAngle--;
        } else {
          angleDepth = 0;
        }
        continue;
      }
      if (
        ch === ';'
        || ch === '?'
        || (ch === '&' && next === '&')
        || (ch === '|' && next === '|')
        || (ch === '=' && (next === '=' || prev === '!' || prev === '<' || prev === '>'))
      ) {
        angleDepth = 0;
        parensAfterAngle = 0;
        if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) k++;
        continue;
      }
    }
    if (ch === '<' && next !== '=' && next !== '<' && k > 0 && /[A-Za-z0-9_$)\]]/.test(prev)) {
      angleDepth++;
    } else if (ch === '>' && angleDepth > 0 && parensAfterAngle === 0) {
      angleDepth--;
    }
  }
  return angleDepth > 0 && braceDepth === 0 && parensAfterAngle === 0;
}

function hasRuntimeCallbackInSlice(maskedLine: string, startCol: number): boolean {
  let pos = startCol;
  while (pos < maskedLine.length) {
    const arrowIdx = maskedLine.indexOf('=>', pos);
    const fnMatch = TS_INLINE_FUNCTION_RE.exec(maskedLine.slice(pos));
    const fnIdx = fnMatch ? pos + fnMatch.index : -1;
    if (arrowIdx === -1 && fnIdx === -1) return false;
    if (fnIdx !== -1 && (arrowIdx === -1 || fnIdx < arrowIdx)) return true;
    if (!isTypePositionArrow(maskedLine, arrowIdx)) return true;
    pos = arrowIdx + 2;
  }
  return false;
}

function sliceInlineBody(
  maskedLine: string,
  bodyStartCol: number,
  bodyEndCol: number,
  isBraceBody: boolean,
): string {
  if (!isBraceBody) return maskedLine.slice(bodyStartCol, bodyEndCol);
  const openCol = bodyStartCol - 1;
  const closeCol = findBalancedClose(maskedLine, openCol, '{', '}');
  return closeCol > openCol
    ? maskedLine.slice(bodyStartCol, Math.min(closeCol, bodyEndCol))
    : maskedLine.slice(bodyStartCol, bodyEndCol);
}

function hasInlineNestedDeclaration(
  maskedLine: string,
  bodyStartCol: number,
  bodyEndCol: number,
  isBraceBody: boolean,
  parentKind: 'class' | 'callable' = 'callable',
): boolean {
  const inner = sliceInlineBody(maskedLine, bodyStartCol, bodyEndCol, isBraceBody);
  return splitTopLevelLineSegments(inner, bodyStartCol)
    .some((segment) => extractDeclarationInSegment(segment.text, parentKind) !== null);
}

function findInlineBodyStartCol(
  maskedLine: string,
  segStart: number,
  segEnd: number,
  decl: SegmentDeclaration,
): { col: number; isBrace: boolean } | null {
  const singleLine: MaskedTsJsFile = {
    codeLines: [maskedLine.slice(0, segEnd)],
    openTemplateAtEnd: [false],
  };
  const block = findTsJsBlockEnd(singleLine, 0, {
    startCol: segStart,
    expectParenHeader: decl.kind === 'callable' && decl.hasParen,
    skipHeaderGenerics: decl.kind === 'class',
    isArrowFunction: decl.isArrow,
  });
  if (block.bodyOpenCol >= 0) return { col: block.bodyOpenCol + 1, isBrace: true };
  if (block.arrowCol >= 0) return { col: block.arrowCol + 2, isBrace: false };
  return null;
}

function emitInlineBodyAmbiguities(
  maskedLine: string,
  bodyStartCol: number,
  bodyEndCol: number,
  isBraceBody: boolean,
  lineNum: number,
  innerDepth: number,
  parentKind: 'class' | 'callable',
  entries: OutlineEntry[],
): void {
  const inner = sliceInlineBody(maskedLine, bodyStartCol, bodyEndCol, isBraceBody);
  for (const segment of splitTopLevelLineSegments(inner, bodyStartCol)) {
    const nested = extractDeclarationInSegment(segment.text, parentKind);
    if (!nested) continue;
    entries.push({
      kind: 'ambiguous',
      name: nested.name,
      startLine: lineNum,
      endLine: lineNum,
      depth: innerDepth,
    });
    const segEnd = segment.startCol + segment.text.length;
    const nestedBody = findInlineBodyStartCol(maskedLine, segment.startCol, segEnd, nested);
    if (nestedBody) {
      emitInlineBodyAmbiguities(
        maskedLine,
        nestedBody.col,
        segEnd,
        nestedBody.isBrace,
        lineNum,
        innerDepth + 1,
        nested.kind,
        entries,
      );
    }
  }
}

function scanRuntimeCallbacksOnLine(
  maskedFile: MaskedTsJsFile,
  lineIdx: number,
  startCol: number,
  depth: number,
  entries: OutlineEntry[],
  containerEndStack: Array<{ endLine: number; kind: string }>,
): void {
  const maskedLine = maskedFile.codeLines[lineIdx]!;
  const lineNum = lineIdx + 1;
  let searchCol = startCol;

  while (searchCol < maskedLine.length) {
    const arrowIdx = maskedLine.indexOf('=>', searchCol);
    const fnMatch = TS_INLINE_FUNCTION_RE.exec(maskedLine.slice(searchCol));
    const fnIdx = fnMatch ? searchCol + fnMatch.index : -1;
    if (arrowIdx === -1 && fnIdx === -1) return;

    const useArrow = arrowIdx !== -1 && (fnIdx === -1 || arrowIdx < fnIdx);
    if (useArrow && isTypePositionArrow(maskedLine, arrowIdx)) {
      searchCol = arrowIdx + 2;
      continue;
    }

    const scanStart = useArrow ? arrowIdx + 2 : fnIdx;
    const block = findTsJsBlockEnd(maskedFile, lineIdx, {
      startCol: scanStart,
      expectParenHeader: !useArrow,
      expectConciseBodyStart: useArrow,
      stopAtExpressionBoundary: useArrow,
    });
    entries.push({ kind: 'anonymous', name: '', startLine: lineNum, endLine: block.endLine, depth });
    if (block.endLine > lineNum) {
      containerEndStack.push({ endLine: block.endLine, kind: 'anonymous' });
      return;
    }
    searchCol = Math.max(scanStart + 1, block.endCol + 1);
  }
}

/**
 * Shared recording helper for all TS/JS callable declarations (`function`, arrow/function `const`,
 * class methods, and class arrow/function fields). Handles same-line callback ambiguity, nested
 * declarations sharing the header line, container stack pushing, and next-line advancement.
 */
function recordCallableDeclaration(
  maskedFile: MaskedTsJsFile,
  lineIdx: number,
  kind: 'function' | 'method',
  baseName: string,
  displayName: string,
  block: TsJsBlockScanResult,
  depth: number,
  entries: OutlineEntry[],
  containerEndStack: Array<{ endLine: number; kind: string }>,
): number {
  const lineNum = lineIdx + 1;
  const isBraceBody = block.bodyOpenCol >= 0;
  const bodyScanLine = isBraceBody ? block.bodyOpenLine : block.arrowLine;
  const bodyScanCol = isBraceBody
    ? block.bodyOpenCol + 1
    : (block.arrowCol >= 0 ? block.arrowCol + 2 : -1);

  if (block.endLine === lineNum) {
    const maskedLine = maskedFile.codeLines[lineIdx]!;
    if (
      bodyScanCol >= 0
      && (
        hasRuntimeCallbackInSlice(maskedLine, bodyScanCol)
        || hasInlineNestedDeclaration(maskedLine, bodyScanCol, maskedLine.length, isBraceBody)
      )
    ) {
      entries.push({ kind: 'ambiguous', name: baseName, startLine: lineNum, endLine: lineNum, depth });
      emitInlineBodyAmbiguities(maskedLine, bodyScanCol, maskedLine.length, isBraceBody, lineNum, depth + 1, 'callable', entries);
      return lineIdx + 1;
    }
    entries.push({ kind, name: displayName, startLine: lineNum, endLine: block.endLine, depth });
    return lineIdx + 1;
  }

  entries.push({ kind, name: displayName, startLine: lineNum, endLine: block.endLine, depth });
  containerEndStack.push({ endLine: block.endLine, kind });

  if (bodyScanCol < 0 || bodyScanLine > block.endLine) {
    return block.endLine;
  }

  const scanLineIdx = bodyScanLine - 1;
  const tailLine = maskedFile.codeLines[scanLineIdx]!;
  const tailSlice = tailLine.slice(bodyScanCol);
  const nestedOnHeader = splitTopLevelLineSegments(tailSlice, bodyScanCol)
    .map((seg) => ({ seg, decl: extractDeclarationInSegment(seg.text) }))
    .filter((item): item is { seg: LineSegment; decl: SegmentDeclaration } => item.decl !== null);

  if (nestedOnHeader.length > 0) {
    const innerDepth = containerEndStack.length;
    for (let idx = 0; idx < nestedOnHeader.length; idx++) {
      const { seg, decl } = nestedOnHeader[idx]!;
      const isLast = idx === nestedOnHeader.length - 1;
      const nestedBlock = isLast
        ? findTsJsBlockEnd(maskedFile, scanLineIdx, {
          startCol: seg.startCol,
          expectParenHeader: decl.kind === 'callable' && decl.hasParen,
          skipHeaderGenerics: decl.kind === 'class',
          isArrowFunction: decl.isArrow,
        })
        : null;
      const nestedEnd = nestedBlock ? nestedBlock.endLine : bodyScanLine;
      entries.push({
        kind: 'ambiguous',
        name: decl.name,
        startLine: bodyScanLine,
        endLine: decl.kind === 'class' && nestedEnd > bodyScanLine ? bodyScanLine : nestedEnd,
        depth: innerDepth,
      });
      if (!isLast || nestedEnd === bodyScanLine) {
        const segEnd = seg.startCol + seg.text.length;
        const nestedBody = nestedBlock
          ? (nestedBlock.bodyOpenCol >= 0
            ? { col: nestedBlock.bodyOpenCol + 1, isBrace: true }
            : nestedBlock.arrowCol >= 0
              ? { col: nestedBlock.arrowCol + 2, isBrace: false }
              : null)
          : findInlineBodyStartCol(tailLine, seg.startCol, segEnd, decl);
        if (nestedBody) {
          emitInlineBodyAmbiguities(
            tailLine,
            nestedBody.col,
            segEnd,
            nestedBody.isBrace,
            bodyScanLine,
            innerDepth + 1,
            decl.kind,
            entries,
          );
        }
      } else if (nestedBlock && nestedEnd > bodyScanLine) {
        containerEndStack.push({ endLine: nestedEnd, kind: decl.kind === 'class' ? 'class' : 'ambiguous' });
      }
    }
    return bodyScanLine;
  }

  scanRuntimeCallbacksOnLine(
    maskedFile,
    scanLineIdx,
    bodyScanCol,
    containerEndStack.length,
    entries,
    containerEndStack,
  );
  return bodyScanLine;
}

/**
 * Locate the top-level assignment `=` across one or more masked TS/JS lines, skipping type
 * annotations (`(...)`, `{...}`, `[...]`, `<...>`) and `=>` / comparison operators.
 */
function findDeclarationAssignment(
  maskedFile: MaskedTsJsFile,
  startIdx: number,
  startCol: number,
): { eqLineIdx: number; eqCol: number } | null {
  const { codeLines, openTemplateAtEnd } = maskedFile;
  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  let angleDepth = 0;
  let lastNonEmptyTrimmed = '';

  for (let i = startIdx; i < codeLines.length; i++) {
    const line = codeLines[i]!;
    const initialCol = i === startIdx ? startCol : 0;
    for (let c = initialCol; c < line.length; c++) {
      const ch = line[c]!;
      const prev = c > 0 ? line[c - 1]! : '';
      const next = line[c + 1] ?? '';

      if (ch === '=' && next === '>') {
        c++;
        continue;
      }
      if (ch === '(') parenDepth++;
      else if (ch === ')' && parenDepth > 0) parenDepth--;
      else if (ch === '{') braceDepth++;
      else if (ch === '}' && braceDepth > 0) braceDepth--;
      else if (ch === '[') bracketDepth++;
      else if (ch === ']' && bracketDepth > 0) bracketDepth--;
      else if (ch === '<' && next !== '=' && next !== '<') angleDepth++;
      else if (ch === '>' && angleDepth > 0) angleDepth--;
      else if (
        ch === '='
        && parenDepth === 0
        && braceDepth === 0
        && bracketDepth === 0
        && angleDepth === 0
        && next !== '='
        && prev !== '='
        && prev !== '!'
        && prev !== '<'
        && prev !== '>'
      ) {
        return { eqLineIdx: i, eqCol: c };
      } else if (
        ch === ';'
        && parenDepth === 0
        && braceDepth === 0
        && bracketDepth === 0
        && angleDepth === 0
      ) {
        return null;
      }
    }

    const trimmed = line.trim();
    if (trimmed.length > 0) lastNonEmptyTrimmed = trimmed;

    if (
      parenDepth === 0
      && braceDepth === 0
      && bracketDepth === 0
      && angleDepth === 0
      && !openTemplateAtEnd[i]
    ) {
      let nextNonEmpty = '';
      for (let k = i + 1; k < codeLines.length; k++) {
        const candidate = codeLines[k]!.trim();
        if (candidate.length > 0) {
          nextNonEmpty = candidate;
          break;
        }
      }
      const effectiveLine = trimmed.length > 0 ? trimmed : lastNonEmptyTrimmed;
      if (!lineRequiresContinuation(effectiveLine, nextNonEmpty, true)) {
        return null;
      }
    }
  }
  return null;
}

function findTopLevelAssignmentIndex(text: string): number {
  return findDeclarationAssignment({ codeLines: [text], openTemplateAtEnd: [false] }, 0, 0)?.eqCol ?? -1;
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

function parseTsJsOutline(lines: string[]): OutlineEntry[] {
  const entries: OutlineEntry[] = [];
  const containerEndStack: Array<{ endLine: number; kind: string }> = [];
  const maskedFile = maskTsJsLines(lines);
  const { codeLines } = maskedFile;

  let i = 0;
  while (i < lines.length) {
    const lineNum = i + 1;
    for (let s = containerEndStack.length - 1; s >= 0; s--) {
      if (lineNum > containerEndStack[s]!.endLine) {
        containerEndStack.splice(s, 1);
      }
    }

    const line = codeLines[i]!;
    const trimmed = line.trim();
    if (!trimmed) {
      i++;
      continue;
    }

    const depth = containerEndStack.length;
    const parentKind = containerEndStack[depth - 1]?.kind;

    // Detect multiple declarations sharing one line (or a new declaration sharing a line with a closing `}`).
    const segments = splitTopLevelLineSegments(line);
    if (segments.length > 1) {
      const closesPriorBlock = segments[0]!.text.startsWith('}');
      const poppedContainer = closesPriorBlock && containerEndStack[depth - 1]?.endLine === lineNum;
      const afterCloseParentKind = poppedContainer ? containerEndStack[depth - 2]?.kind : parentKind;
      const declared = segments
        .map((seg, segIdx) => ({
          seg,
          decl: extractDeclarationInSegment(seg.text, segIdx > 0 ? afterCloseParentKind : parentKind),
        }))
        .filter((item): item is { seg: LineSegment; decl: SegmentDeclaration } => item.decl !== null);

      if (declared.length > 1 || (closesPriorBlock && declared.length >= 1)) {
        if (closesPriorBlock) {
          for (const prev of entries) {
            if (prev.endLine === lineNum && prev.kind !== 'anonymous') {
              if (prev.kind === 'class') {
                prev.kind = 'ambiguous';
                prev.startLine = lineNum;
                prev.endLine = lineNum;
              } else {
                prev.kind = 'ambiguous';
              }
            }
          }
          if (poppedContainer) {
            containerEndStack.pop();
          }
        }
        const entryDepth = containerEndStack.length;
        for (let idx = 0; idx < declared.length; idx++) {
          const { seg, decl } = declared[idx]!;
          const isLast = idx === declared.length - 1;
          const trailingBlock = isLast
            ? findTsJsBlockEnd(maskedFile, i, {
              startCol: seg.startCol,
              expectParenHeader: decl.kind === 'callable' && decl.hasParen,
              skipHeaderGenerics: decl.kind === 'class',
              isArrowFunction: decl.isArrow,
            })
            : null;
          const endLine = trailingBlock ? trailingBlock.endLine : lineNum;
          entries.push({
            kind: 'ambiguous',
            name: decl.name,
            startLine: lineNum,
            endLine: decl.kind === 'class' ? lineNum : endLine,
            depth: entryDepth,
          });
          if (!isLast || endLine === lineNum) {
            const segEnd = seg.startCol + seg.text.length;
            const inlineBody = trailingBlock
              ? (trailingBlock.bodyOpenCol >= 0
                ? { col: trailingBlock.bodyOpenCol + 1, isBrace: true }
                : trailingBlock.arrowCol >= 0
                  ? { col: trailingBlock.arrowCol + 2, isBrace: false }
                  : null)
              : findInlineBodyStartCol(line, seg.startCol, segEnd, decl);
            if (inlineBody) {
              emitInlineBodyAmbiguities(
                line,
                inlineBody.col,
                segEnd,
                inlineBody.isBrace,
                lineNum,
                entryDepth + 1,
                decl.kind,
                entries,
              );
            }
          } else if (trailingBlock && endLine > lineNum) {
            containerEndStack.push({
              endLine,
              kind: decl.kind === 'class' ? 'class' : 'ambiguous',
            });
          }
        }
        i++;
        continue;
      }
    }

    const fnDecl = matchDeclarationWithGenerics(codeLines, i, TS_FUNCTION_PREFIX_RE, 2, '(');
    if (fnDecl) {
      const block = findTsJsBlockEnd(maskedFile, i, { expectParenHeader: true });
      const paramSig = fnDecl.openParenOnStartLine >= 0
        ? extractBalancedParamSig(lines[i]!, line, fnDecl.openParenOnStartLine)
        : '(...)';
      i = recordCallableDeclaration(
        maskedFile,
        i,
        'function',
        fnDecl.name,
        `${fnDecl.name}${paramSig}`,
        block,
        depth,
        entries,
        containerEndStack,
      );
      continue;
    }

    const classMatch = TS_CLASS_PREFIX_RE.exec(trimmed);
    if (classMatch) {
      const block = findTsJsBlockEnd(maskedFile, i, { skipHeaderGenerics: true });
      entries.push({
        kind: 'class',
        name: classMatch[1]!,
        startLine: lineNum,
        endLine: block.endLine,
        depth,
      });
      if (block.endLine === lineNum && block.bodyOpenCol >= 0) {
        emitInlineBodyAmbiguities(line, block.bodyOpenCol + 1, line.length, true, lineNum, depth + 1, 'class', entries);
        i++;
        continue;
      }
      containerEndStack.push({ endLine: block.endLine, kind: 'class' });
      i = block.bodyOpenCol >= 0 ? block.bodyOpenLine : i + 1;
      continue;
    }

    const ifaceMatch = /^(?:export\s+(?:default\s+)?)?interface\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(trimmed);
    if (ifaceMatch) {
      const block = findTsJsBlockEnd(maskedFile, i, { skipHeaderGenerics: true });
      if (depth === 0) {
        entries.push({
          kind: 'interface',
          name: ifaceMatch[1]!,
          startLine: lineNum,
          endLine: block.endLine,
          depth: 0,
        });
      }
      i = block.endLine;
      continue;
    }

    const typeDecl = matchDeclarationWithGenerics(codeLines, i, TS_TYPE_PREFIX_RE, 1, '=');
    if (typeDecl) {
      const block = findTsJsBlockEnd(maskedFile, i, { skipHeaderGenerics: true, braceBodyAllowed: false });
      if (depth === 0) {
        entries.push({
          kind: 'type',
          name: typeDecl.name,
          startLine: lineNum,
          endLine: block.endLine,
          depth: 0,
        });
      }
      i = block.endLine;
      continue;
    }

    if (depth === 0) {
      const enumMatch = /^(?:export\s+)?(?:const\s+)?enum\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(trimmed);
      if (enumMatch) {
        const block = findTsJsBlockEnd(maskedFile, i);
        entries.push({
          kind: 'enum',
          name: enumMatch[1]!,
          startLine: lineNum,
          endLine: block.endLine,
          depth: 0,
        });
        i = block.endLine;
        continue;
      }
    }

    let anonSearchStart = 0;
    let skipAnonymous = false;
    const lineOffset = line.indexOf(trimmed);
    const destructuredVar = /^(?:export\s+(?:default\s+)?)?(?:const|let|var)\s*[\[{]/.exec(trimmed);
    if (destructuredVar) {
      const patternStartCol = lineOffset + destructuredVar[0].length - 1;
      const assign = findDeclarationAssignment(maskedFile, i, patternStartCol);
      if (!assign) {
        i = findTsJsBlockEnd(maskedFile, i, { braceBodyAllowed: false, skipHeaderGenerics: true }).endLine;
        continue;
      }
      if (assign.eqLineIdx > i) {
        scanRuntimeCallbacksOnLine(maskedFile, assign.eqLineIdx, assign.eqCol + 1, depth, entries, containerEndStack);
        i = assign.eqLineIdx + 1;
        continue;
      }
      anonSearchStart = assign.eqCol + 1;
    }

    const constMatch = /^(?:export\s+(?:default\s+)?)?(const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(trimmed);
    if (constMatch) {
      const afterName = trimmed.slice(constMatch[0].length);
      const afterNameCol = lineOffset + constMatch[0].length;
      const assign = findDeclarationAssignment(maskedFile, i, afterNameCol);
      if (!assign) {
        if (afterName.trimStart().startsWith(':')) {
          i = findTsJsBlockEnd(maskedFile, i, { braceBodyAllowed: false, skipHeaderGenerics: true }).endLine;
          continue;
        }
        skipAnonymous = true;
      } else {
        const rhsTrimmed = codeLines[assign.eqLineIdx]!.slice(assign.eqCol + 1).trim();
        const headerText = collectArrowHeaderText(codeLines, assign.eqLineIdx, rhsTrimmed);
        const arrowHeader = parseArrowHeader(headerText);
        const isFnExpr = /^(?:async\s+)?function\b/.test(headerText.trimStart());
        const startCol = assign.eqCol + 1;

        if (arrowHeader.isArrow || isFnExpr) {
          const block = findTsJsBlockEnd(maskedFile, assign.eqLineIdx, {
            expectParenHeader: arrowHeader.hasParenHeader || isFnExpr,
            isArrowFunction: arrowHeader.isArrow,
            startCol,
          });
          i = recordCallableDeclaration(
            maskedFile,
            i,
            'function',
            constMatch[2]!,
            constMatch[2]!,
            block,
            depth,
            entries,
            containerEndStack,
          );
          continue;
        }

        if (depth === 0 && trimmed.startsWith('export ')) {
          const block = findTsJsBlockEnd(maskedFile, assign.eqLineIdx, { startCol, braceBodyAllowed: false });
          entries.push({
            kind: constMatch[1]!,
            name: constMatch[2]!,
            startLine: lineNum,
            endLine: block.endLine,
            depth,
          });
          i = block.endLine;
          continue;
        }

        if (assign.eqLineIdx > i) {
          scanRuntimeCallbacksOnLine(maskedFile, assign.eqLineIdx, startCol, depth, entries, containerEndStack);
          i = assign.eqLineIdx + 1;
          continue;
        }

        anonSearchStart = startCol;
      }
    }

    if (parentKind === 'class') {
      if (/^static\s*\{/.test(trimmed)) {
        const block = findTsJsBlockEnd(maskedFile, i);
        if (block.endLine > lineNum) {
          containerEndStack.push({ endLine: block.endLine, kind: 'block' });
          i = block.bodyOpenCol >= 0 ? block.bodyOpenLine : i + 1;
        } else {
          i++;
        }
        continue;
      }

      const methodDecl = matchDeclarationWithGenerics(codeLines, i, TS_METHOD_PREFIX_RE, 2, '(');
      if (methodDecl && !CONTROL_FLOW_KEYWORDS.has(methodDecl.name)) {
        const block = findTsJsBlockEnd(maskedFile, i, { expectParenHeader: true });
        const paramSig = methodDecl.openParenOnStartLine >= 0
          ? extractBalancedParamSig(lines[i]!, line, methodDecl.openParenOnStartLine)
          : '(...)';
        i = recordCallableDeclaration(
          maskedFile,
          i,
          'method',
          methodDecl.name,
          `${methodDecl.name}${paramSig}`,
          block,
          depth,
          entries,
          containerEndStack,
        );
        continue;
      }

      const fieldMatch = TS_CLASS_FIELD_RE.exec(trimmed);
      if (fieldMatch) {
        const fieldName = fieldMatch[1]!;
        const afterName = trimmed.slice(fieldMatch[0].length);
        const afterNameCol = lineOffset + fieldMatch[0].length;
        const assign = findDeclarationAssignment(maskedFile, i, afterNameCol);
        if (assign) {
          const rhsTrimmed = codeLines[assign.eqLineIdx]!.slice(assign.eqCol + 1).trim();
          const startCol = assign.eqCol + 1;
          const headerText = collectArrowHeaderText(codeLines, assign.eqLineIdx, rhsTrimmed);
          const arrowHeader = parseArrowHeader(headerText);
          const isFnExpr = /^(?:async\s+)?function\b/.test(headerText.trimStart());
          if (arrowHeader.isArrow || isFnExpr) {
            const block = findTsJsBlockEnd(maskedFile, assign.eqLineIdx, {
              expectParenHeader: arrowHeader.hasParenHeader || isFnExpr,
              isArrowFunction: arrowHeader.isArrow,
              startCol,
            });
            i = recordCallableDeclaration(
              maskedFile,
              i,
              'method',
              fieldName,
              fieldName,
              block,
              depth,
              entries,
              containerEndStack,
            );
            continue;
          }
          const block = findTsJsBlockEnd(maskedFile, assign.eqLineIdx, { startCol, braceBodyAllowed: false });
          if (block.endLine > assign.eqLineIdx + 1) {
            containerEndStack.push({ endLine: block.endLine, kind: 'field' });
            scanRuntimeCallbacksOnLine(maskedFile, assign.eqLineIdx, startCol, containerEndStack.length, entries, containerEndStack);
            i = assign.eqLineIdx + 1;
            continue;
          }
          scanRuntimeCallbacksOnLine(maskedFile, assign.eqLineIdx, startCol, depth, entries, containerEndStack);
          i = assign.eqLineIdx + 1;
          continue;
        }
        if (afterName.trimStart().startsWith(':')) {
          i = findTsJsBlockEnd(maskedFile, i, { braceBodyAllowed: false, skipHeaderGenerics: true }).endLine;
          continue;
        }
        skipAnonymous = true;
      }
    }

    if (
      !skipAnonymous
      && !/^(?:export\s+)?(?:type|interface|declare)\b/.test(trimmed)
      && !/^[A-Za-z_$#][\w$]*\??\s*:\s*[^=]*=>[^=]*;$/.test(trimmed)
    ) {
      scanRuntimeCallbacksOnLine(maskedFile, i, anonSearchStart, depth, entries, containerEndStack);
    }
    i++;
  }

  return entries;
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
      return { lang: 'typescript', entries: parseTsJsOutline(lines) };
    case '.js':
    case '.jsx':
    case '.mjs':
    case '.cjs':
      return { lang: 'javascript', entries: parseTsJsOutline(lines) };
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
