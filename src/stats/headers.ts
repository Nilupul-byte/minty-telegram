// Security headers for the public stats page and its files.
//
// The page loads only its own images and /stats.json, so the policy allows
// nothing else: no other origin, no framing, no forms, no plugins. Its one
// inline script embeds the live data, so it is allowed by a hash computed
// over each page as served (no 'unsafe-inline' for scripts). Inline styles
// stay allowed: the charts size their bars with style attributes.
import { createHash } from 'node:crypto';

/** For every response: no MIME sniffing, no referrer sent to explorers or Telegram. */
export const BASE_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

/** The script-src sources that allow exactly the inline scripts in this HTML. */
export function inlineScriptHashes(html: string): string[] {
  return [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map(m => `'sha256-${createHash('sha256').update(m[1], 'utf8').digest('base64')}'`);
}

export function pageSecurityHeaders(html: string): Record<string, string> {
  const scripts = inlineScriptHashes(html);
  const csp = [
    "default-src 'none'",
    `script-src ${scripts.length ? scripts.join(' ') : "'none'"}`,
    "style-src 'unsafe-inline'",
    "img-src 'self'",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
  return {
    ...BASE_SECURITY_HEADERS,
    'Content-Security-Policy': csp,
    'X-Frame-Options': 'DENY',
    'Cross-Origin-Opener-Policy': 'same-origin',
  };
}
