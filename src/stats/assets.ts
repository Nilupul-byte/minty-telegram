// Static images for the public stats page: Minty's logo and token icons, made by
// scripts/token-icons.ts and committed under assets/. Read once at startup and
// served as they are (the bot never fetches icon URLs).
import { readdirSync, readFileSync } from 'node:fs';

const DIR = new URL('../../assets/', import.meta.url);
const files = new Map<string, Buffer>();
try { files.set('/stats/minty.webp', readFileSync(new URL('minty.webp', DIR))); } catch { /* no logo: the page falls back to a plain mark */ }
try {
  for (const f of readdirSync(new URL('tokens/', DIR))) {
    if (/^[0-9a-f]{64}\.webp$/.test(f)) files.set(`/stats/t/${f}`, readFileSync(new URL(`tokens/${f}`, DIR)));
  }
} catch { /* no icons: initials everywhere */ }

/** Categories that have an icon. */
export const iconCategories: ReadonlySet<string> = new Set([...files.keys()].filter(k => k.startsWith('/stats/t/')).map(k => k.slice(9, 73)));
export const hasLogo = files.has('/stats/minty.webp');

/** The image at this path, or null. */
export function statsAsset(pathname: string): Buffer | null {
  return files.get(pathname) ?? null;
}
