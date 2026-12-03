/**
 * URL sanitizer for model-controlled markdown.
 *
 * ChatMessage renders assistant/LLM-generated markdown. HTML is disabled by
 * default in react-markdown, but link/image URLs are still model-controlled,
 * so a `[click](javascript:...)` link could execute script on click.
 *
 * This guard-rail neutralizes dangerous URL schemes (javascript:, vbscript:,
 * data:, file:) before react-markdown renders them via its `urlTransform` prop.
 * Anything unsafe collapses to an empty string, which react-markdown renders as
 * an inert anchor. Keep HTML disabled (do NOT add rehype-raw) alongside this.
 */

// Schemes that must never be allowed through from model-controlled text.
const DANGEROUS_SCHEME = /^(?:javascript|vbscript|data|file):/i;

/**
 * Characters that can hide a URL scheme from a naive prefix check:
 * C0 controls (U+0000–U+001F), DEL (U+007F), and any whitespace, including
 * Unicode spaces that `\s` matches. Checked by code point so the source
 * never puts a control character inside a regular expression.
 */
function isObfuscationChar(char: string): boolean {
  const code = char.charCodeAt(0);
  return code <= 0x1f || code === 0x7f || /\s/.test(char);
}

function stripObfuscation(url: string): string {
  let stripped = '';
  for (const char of url) {
    if (!isObfuscationChar(char)) stripped += char;
  }
  return stripped;
}

export function sanitizeUrl(url: string): string {
  if (!url) return '';

  // Strip control chars / whitespace that can be used to obfuscate the scheme
  // (e.g. "java\tscript:alert(1)" or leading newlines).
  const stripped = stripObfuscation(url);

  if (DANGEROUS_SCHEME.test(stripped)) {
    return '';
  }

  return url;
}
