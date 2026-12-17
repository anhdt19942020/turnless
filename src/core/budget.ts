export const DEFAULT_MAX_CHARS = 8000;
export const MAX_ALLOWED_CHARS = 32000;
export const HARD_MAX_BYTES = 65536;

export function clampMaxChars(requested?: number, fallback = DEFAULT_MAX_CHARS): number {
  if (typeof requested !== 'number' || !Number.isFinite(requested) || requested <= 0) {
    return fallback;
  }
  return Math.min(Math.max(Math.floor(requested), 200), MAX_ALLOWED_CHARS);
}

/**
 * Shorten one log line by dropping its middle, so a single huge line cannot crowd later lines out of a budget.
 */
export function clipLongLine(line: string, maxLineChars: number): string {
  if (line.length <= maxLineChars) return line;
  const keep = Math.floor((maxLineChars - 40) / 2);
  return `${line.slice(0, keep)} [... ${line.length - 2 * keep} chars ...] ${line.slice(-keep)}`;
}

/**
 * Enforce both character and UTF-8 byte output budgets with a deterministic footer.
 */
export function capOutput(
  text: string,
  maxChars = DEFAULT_MAX_CHARS,
  hardMaxBytes = HARD_MAX_BYTES,
): { text: string; truncated: boolean } {
  const effectiveChars = clampMaxChars(maxChars);
  const totalChars = text.length;
  const totalBytes = Buffer.byteLength(text, 'utf8');

  if (totalChars <= effectiveChars && totalBytes <= hardMaxBytes) {
    return { text, truncated: false };
  }

  // The footer counts against the budget, so reserve its worst-case length before cutting.
  const footerFor = (shown: number): string =>
    `\n\n[truncated: showed ${shown} of ${totalChars} chars (${totalBytes} bytes); narrow query/ranges or raise maxChars]`;
  const footerReserve = footerFor(totalChars).length;
  let cut = text.slice(0, Math.max(0, effectiveChars - footerReserve));
  while (Buffer.byteLength(cut, 'utf8') > hardMaxBytes - footerReserve && cut.length > 0) {
    cut = cut.slice(0, Math.floor(cut.length * 0.85));
  }

  // Avoid splitting mid-line when possible to keep output clean.
  const lastNewline = cut.lastIndexOf('\n');
  if (lastNewline > cut.length * 0.6) {
    cut = cut.slice(0, lastNewline);
  }

  return { text: cut + footerFor(cut.length), truncated: true };
}
