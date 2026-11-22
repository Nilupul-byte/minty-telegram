// Token icon URLs (BCMR) are fetched only by scripts/token-emoji.ts, which turns the
// reviewed tokens' icons into Telegram custom emoji. This guard decides which URLs it may fetch.
/** Only plain public https hosts: no localhost, *.internal, *.local, or literal IPs. */
export function safeIconUrl(raw: string): URL | null {
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password) return null;
  const h = u.hostname.toLowerCase();
  if (h === 'localhost' || /\.(internal|local|localhost)$/.test(h) || /^[\d.]+$/.test(h) || h.includes(':') || !h.includes('.')) return null;
  return u;
}
