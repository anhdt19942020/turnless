export const DEFAULT_MAX_CHARS = 8000;
export const MAX_ALLOWED_CHARS = 32000;
export const HARD_MAX_BYTES = 65536;
export const MIN_MAX_CHARS = 200;

export function clampMaxChars(requested?: number, fallback = DEFAULT_MAX_CHARS): number {
  if (typeof requested !== 'number' || !Number.isFinite(requested) || requested <= 0) {
    return fallback;
  }
  return Math.min(Math.max(Math.floor(requested), MIN_MAX_CHARS), MAX_ALLOWED_CHARS);
}

// Room for ` [... N chars ...] ` between the kept ends.
const CLIP_MARKER_RESERVE_CHARS = 40;

/**
 * Shorten one log line by dropping its middle, so a single huge line cannot crowd later lines out of a budget.
 */
export function clipLongLine(line: string, maxLineChars: number): string {
  if (line.length <= maxLineChars) return line;
  const keep = Math.floor((maxLineChars - CLIP_MARKER_RESERVE_CHARS) / 2);
  // No room for the marker and both ends: keep the start, still within the limit.
  if (keep < 1) return line.slice(0, Math.max(0, maxLineChars));
  return `${line.slice(0, keep)} [... ${line.length - 2 * keep} chars ...] ${line.slice(-keep)}`;
}

/**
 * Fit a command report into `maxChars` by keeping its title line and as much of the log's end as fits:
 * the failing line is usually last, where a head cut would drop it.
 */
export function clipKeepingTitleAndTail(report: string, maxChars: number): string {
  if (report.length <= maxChars) return report;
  const newline = report.indexOf('\n');
  const title = newline === -1 ? report : report.slice(0, newline);
  const log = newline === -1 ? '' : report.slice(newline + 1);
  const shownTitle = clipLongLine(title, Math.floor(maxChars / 2));
  const logRoom = Math.max(0, maxChars - shownTitle.length - 1);
  return logRoom === 0 ? shownTitle : `${shownTitle}\n${log.slice(-logRoom)}`;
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
