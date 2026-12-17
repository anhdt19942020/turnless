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

const MAX_PATHS = 40;
const MAX_OUTLINE_FILE_BYTES = 4 * 1024 * 1024;

interface BraceScanOptions {
  hashComments?: boolean;
  backtickStrings?: boolean;
  expectParenHeader?: boolean;
  isArrowFunction?: boolean;
  startCol?: number;
}

const TYPE_PREFIX_TOKENS = new Set([':', '|', '&', '<', ',', '[', '?']);

/**
 * Locate the top-level assignment `=` in a TS/JS declaration suffix, skipping type
 * annotations (`(...)`, `{...}`, `[...]`, `<...>`) and `=>` / comparison operators.
 */
function findTopLevelAssignmentIndex(text: string): number {
  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  let angleDepth = 0;
  let quote: '"' | "'" | '`' | null = null;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const prev = i > 0 ? text[i - 1]! : '';
    const next = text[i + 1] ?? '';

    if (quote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }

    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '=' && next === '>') {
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
      ch === '='
      && parenDepth === 0
      && braceDepth === 0
      && bracketDepth === 0
      && angleDepth === 0
      && next !== '='
      && prev !== '!'
      && prev !== '<'
      && prev !== '>'
    ) {
      return i;
    }
  }
  return -1;
}

/**
 * Find the 1-based ending line of a brace-delimited or semicolon-terminated declaration
 * starting at 0-based `startIdx`.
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

    // Handle single-line TS/JS declarations without braces or semicolons (ASI).
    if (!seenOpenBrace && braceDepth === 0 && parenDepth === 0 && typeBraceDepth === 0 && !inBlockComment && !quote) {
      if (opts.expectParenHeader && !seenParamClose) {
        continue;
      }
      const trimmed = line.trim();
      const nextLine = lines[i + 1]?.trim() ?? '';
      const continues =
        trimmed.endsWith('=') ||
        trimmed.endsWith('|') ||
        trimmed.endsWith('&') ||
        trimmed.endsWith(',') ||
        trimmed.endsWith('(') ||
        trimmed.endsWith(':') ||
        trimmed.endsWith('=>') ||
        nextLine.startsWith('|') ||
        nextLine.startsWith('&') ||
        nextLine.startsWith('{');
      if (!continues && i > startIdx) {
        return i + 1;
      }
      if (!continues && i === startIdx && !trimmed.endsWith('{')) {
        return i + 1;
      }
    }
  }

  return lines.length;
}

function parseTsJsOutline(lines: string[]): OutlineEntry[] {
  const entries: OutlineEntry[] = [];
  const containerEndStack: number[] = [];

  let i = 0;
  while (i < lines.length) {
    const lineNum = i + 1;
    while (containerEndStack.length > 0 && lineNum > containerEndStack[containerEndStack.length - 1]!) {
      containerEndStack.pop();
    }

    const line = lines[i]!;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) {
      i++;
      continue;
    }

    const depth = containerEndStack.length;

    if (depth === 0) {
      const fnMatch = /^(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*(\*?)\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>]*>)?\s*(\([^)]*\)|\()?/.exec(trimmed);
      if (fnMatch) {
        const endLine = findBraceBlockEnd(lines, i, { backtickStrings: true, expectParenHeader: true });
        const paramSig = fnMatch[3] === '(' ? '(...)' : (fnMatch[3] ?? '()');
        entries.push({
          kind: 'function',
          name: `${fnMatch[2]}${paramSig}`,
          startLine: lineNum,
          endLine,
          depth: 0,
        });
        i = endLine;
        continue;
      }

      const classMatch = /^(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(trimmed);
      if (classMatch) {
        const endLine = findBraceBlockEnd(lines, i, { backtickStrings: true });
        entries.push({
          kind: 'class',
          name: classMatch[1]!,
          startLine: lineNum,
          endLine,
          depth: 0,
        });
        containerEndStack.push(endLine);
        i++;
        continue;
      }

      const ifaceMatch = /^(?:export\s+(?:default\s+)?)?interface\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(trimmed);
      if (ifaceMatch) {
        const endLine = findBraceBlockEnd(lines, i, { backtickStrings: true });
        entries.push({
          kind: 'interface',
          name: ifaceMatch[1]!,
          startLine: lineNum,
          endLine,
          depth: 0,
        });
        i = endLine;
        continue;
      }

      const typeMatch = /^(?:export\s+)?type\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>]*>)?\s*=/.exec(trimmed);
      if (typeMatch) {
        const endLine = findBraceBlockEnd(lines, i, { backtickStrings: true });
        entries.push({
          kind: 'type',
          name: typeMatch[1]!,
          startLine: lineNum,
          endLine,
          depth: 0,
        });
        i = endLine;
        continue;
      }

      const enumMatch = /^(?:export\s+)?(?:const\s+)?enum\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(trimmed);
      if (enumMatch) {
        const endLine = findBraceBlockEnd(lines, i, { backtickStrings: true });
        entries.push({
          kind: 'enum',
          name: enumMatch[1]!,
          startLine: lineNum,
          endLine,
          depth: 0,
        });
        i = endLine;
        continue;
      }

      const constMatch = /^export\s+(?:default\s+)?(const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(trimmed);
      if (constMatch) {
        const afterName = trimmed.slice(constMatch[0].length);
        const eqIdx = findTopLevelAssignmentIndex(afterName);
        const rhsTrimmed = eqIdx !== -1 ? afterName.slice(eqIdx + 1).trim() : '';
        const isContainerLiteral = rhsTrimmed.startsWith('{') || rhsTrimmed.startsWith('[');
        const looksLikeArrowHeader =
          !isContainerLiteral
          && /^(?:async\s*)?(?:\(|[A-Za-z_$][A-Za-z0-9_$]*\s*=>|<)/.test(rhsTrimmed);
        const hasParenHeader = looksLikeArrowHeader && /^(?:async\s*)?(?:<[^>]*>\s*)?\(/.test(rhsTrimmed);
        const rawLine = lines[i]!;
        const startCol = eqIdx !== -1
          ? Math.max(0, rawLine.indexOf(trimmed) + constMatch[0].length + eqIdx + 1)
          : 0;
        const endLine = findBraceBlockEnd(lines, i, {
          backtickStrings: true,
          expectParenHeader: hasParenHeader,
          isArrowFunction: looksLikeArrowHeader,
          startCol,
        });
        const isArrow = looksLikeArrowHeader
          && (/=>/.test(rhsTrimmed) || (endLine > lineNum && /=>/.test(lines.slice(i, Math.min(i + 4, endLine)).join(' '))));
        entries.push({
          kind: isArrow ? 'function' : constMatch[1]!,
          name: constMatch[2]!,
          startLine: lineNum,
          endLine,
          depth: 0,
        });
        i = endLine;
        continue;
      }
    } else {
      // Inside a class body: detect methods (including multi-line signatures) while skipping control-flow keywords.
      const methodMatch = /^(?:(?:public|private|protected|static|readonly|override|abstract|async|get|set)\s+)*(\*?)\s*([A-Za-z_$#][A-Za-z0-9_$]*)\s*(?:<[^>]*>)?\s*(\([^)]*\)|\()/.exec(trimmed);
      if (methodMatch) {
        const name = methodMatch[2]!;
        if (!['if', 'for', 'while', 'switch', 'catch', 'return', 'throw', 'new', 'super'].includes(name)) {
          const endLine = findBraceBlockEnd(lines, i, { backtickStrings: true, expectParenHeader: true });
          const paramSig = methodMatch[3] === '(' ? '(...)' : methodMatch[3]!;
          entries.push({
            kind: 'method',
            name: `${name}${paramSig}`,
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

      if (entries.length === 0) {
        sections.push(`${header}\n(no symbols found)`);
        continue;
      }

      const formatted = entries.map((e) => {
        const pad = '  '.repeat(e.depth);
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
