// Token icons for the trade panel.
//
// Telegram shows the icon as a small link preview above the panel, and fetches
// the image itself: the bot never downloads icons while answering anyone.
// For the reviewed tokens (VAULT_ALLOWLIST) we keep our own copies, fetched in
// the background and served from this bot (GET /icons/<category>.<ext>), so
// their panels don't depend on someone else's icon server. Other tokens use the
// https icon from their own metadata, or show none.
//
// Downloads are only of reviewed tokens' published icon URLs, and are checked:
// https only, no redirects, no internal or literal-IP hosts, a raster image
// type (never SVG), at most 512 KB.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const MAX_BYTES = 512 * 1024;
const TYPES: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };
// No SVG: it can carry script, and these are served from the bot's own domain.
const MIME: Record<string, string> = Object.fromEntries(Object.entries(TYPES).map(([m, e]) => [e, m]));

/** Only plain public https hosts: no localhost, *.internal, *.local, or literal IPs. */
export function safeIconUrl(raw: string): URL | null {
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password) return null;
  const h = u.hostname.toLowerCase();
  if (h === 'localhost' || /\.(internal|local|localhost)$/.test(h) || /^[\d.]+$/.test(h) || h.includes(':') || !h.includes('.')) return null;
  return u;
}

export class IconStore {
  private files = new Map<string, string>(); // category -> file name

  constructor(private dir: string, private publicBase: string | undefined, private fetchFn: typeof fetch = fetch) {
    try {
      mkdirSync(dir, { recursive: true });
      for (const f of readdirSync(dir)) {
        const m = /^([0-9a-f]{64})\.(png|jpg|webp|gif)$/.exec(f);
        if (m) this.files.set(m[1], f);
      }
    } catch { /* no volume: icons fall back to the token's own URL */ }
  }

  /** The URL to show for a token: our copy if we have one, else its own https icon, else null. */
  urlFor(category: string, ownIcon: string | null): string | null {
    const f = this.files.get(category);
    if (f && this.publicBase) return `${this.publicBase.replace(/\/+$/, '')}/icons/${f}`;
    return ownIcon && safeIconUrl(ownIcon) ? ownIcon : null;
  }

  /** Downloads a reviewed token's icon once (no-op when we have it). Never throws. */
  async ensure(category: string, ownIcon: string | null): Promise<void> {
    if (!/^[0-9a-f]{64}$/.test(category) || this.files.has(category) || !ownIcon) return;
    const u = safeIconUrl(ownIcon);
    if (!u) return;
    try {
      const r = await this.fetchFn(u, { signal: AbortSignal.timeout(10_000), redirect: 'error' });
      const type = (r.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
      const ext = TYPES[type];
      if (!r.ok || !ext) return;
      const len = Number(r.headers.get('content-length') ?? '0');
      if (len > MAX_BYTES) return;
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length === 0 || buf.length > MAX_BYTES) return;
      const name = `${category}.${ext}`;
      writeFileSync(path.join(this.dir, name), buf);
      this.files.set(category, name);
    } catch (err) {
      console.warn(`[icons] ${category.slice(0, 8)}: ${(err as Error).message}`);
    }
  }

  /** GET /icons/<category>.<ext>: our stored copy, or null (404). */
  serve(fileName: string): { body: Buffer; type: string } | null {
    const m = /^([0-9a-f]{64})\.(png|jpg|webp|gif)$/.exec(fileName);
    if (!m || this.files.get(m[1]) !== fileName) return null;
    try { return { body: readFileSync(path.join(this.dir, fileName)), type: MIME[m[2]] }; } catch { return null; }
  }
}
