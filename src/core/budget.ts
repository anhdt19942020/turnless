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

  let cut = text.slice(0, effectiveChars);
  while (Buffer.byteLength(cut, 'utf8') > hardMaxBytes - 160 && cut.length > 0) {
    cut = cut.slice(0, Math.floor(cut.length * 0.85));
  }

  // Avoid splitting mid-line when possible to keep output clean.
  const lastNewline = cut.lastIndexOf('\n');
  if (lastNewline > cut.length * 0.6) {
    cut = cut.slice(0, lastNewline);
  }

  const footer = `\n\n[truncated: showed ${cut.length} of ${totalChars} chars (${totalBytes} bytes); narrow query/ranges or raise maxChars]`;
  return { text: cut + footer, truncated: true };
}
