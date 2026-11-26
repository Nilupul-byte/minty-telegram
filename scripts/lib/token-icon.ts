// Download a token's published icon (BCMR, as Cauldron's indexer serves it).
// Shared by scripts/token-emoji.ts (Telegram custom emoji) and scripts/token-icons.ts
// (the stats page). Local admin scripts only: the bot never fetches icon URLs.
import { metaFromIndexer } from '../../src/vault/market.js';
import { safeIconUrl } from '../../src/telegram/icons.js';

// Public IPFS gateways, tried in order (they rate-limit at times).
const IPFS_GATEWAYS = ['https://gateway.pinata.cloud/ipfs/', 'https://ipfs.io/ipfs/', 'https://dweb.link/ipfs/', 'https://w3s.link/ipfs/'];

export type IndexerToken = { token_id: string; display_symbol?: string; bcmr?: { uris?: { icon?: unknown } } };

/** The icon's bytes, or a reason it was skipped. */
export async function downloadTokenIcon(m: IndexerToken | undefined): Promise<{ bytes: Buffer } | { skip: string }> {
  const rawIcon = m?.bcmr?.uris?.icon;
  const ipfs = typeof rawIcon === 'string' && /^ipfs:\/\/[A-Za-z0-9./_-]+$/.test(rawIcon) ? rawIcon.slice(7) : null;
  const candidates = ipfs ? IPFS_GATEWAYS.map(g => `${g}${ipfs}`) : [metaFromIndexer(m as never).icon].filter((x): x is string => !!x);
  const urls = candidates.map(u => safeIconUrl(u)).filter((u): u is URL => !!u);
  if (!urls.length) return { skip: 'no usable icon' };
  for (const u of urls) {
    const res = await fetch(u, { signal: AbortSignal.timeout(30_000) }).catch(() => null);
    if (!res?.ok || !(res.headers.get('content-type') ?? '').startsWith('image/')) continue;
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length > 4_000_000) return { skip: 'icon too large' };
    return { bytes };
  }
  return { skip: 'icon download failed on every gateway' };
}
