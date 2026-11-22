// Token icons as Telegram custom emoji (shown inline before a token's name).
//
// For every token on the reviewed list (VAULT_ALLOWLIST) that publishes an icon
// (BCMR, via Cauldron's indexer): download it, make it a 100x100 PNG, and add it
// to a custom emoji set owned by --owner (a Telegram user; Telegram requires a
// user to own every sticker/emoji set). The emoji ids go into
// src/telegram/token-emoji.json (public ids, committed), which the bot reads.
// Re-run when the list changes: tokens already in the file are skipped.
//
//   npm install --no-save sharp@0.35.5   (image resizing; deliberately NOT a project dependency:
//                                         the bot never needs it, so it stays out of the deploy)
//   DOTENV_CONFIG_PATH=.env.mainnet npx tsx scripts/token-emoji.ts --owner <telegram user id>
//
// Bots may use custom emoji in their own messages since Bot API 9.4.
import 'dotenv/config';
import { readFileSync, writeFileSync } from 'node:fs';
import { net } from '../src/network.js';
import { CAULDRON_INDEXER } from '../src/vault/vendor/discovery.js';
import { metaFromIndexer } from '../src/vault/market.js';
import { safeIconUrl } from '../src/telegram/icons.js';

type SharpFn = (input: Buffer, o?: { animated?: boolean }) => { resize(w: number, h: number, o: unknown): { png(): { toBuffer(): Promise<Buffer> } } };
const sharp: SharpFn = await import('sharp' as string).then(m => (m as { default: SharpFn }).default).catch(() => {
  throw new Error('install the image library first: npm install --no-save sharp@0.35.5');
});
const MAP_FILE = 'src/telegram/token-emoji.json';
// Public IPFS gateways, tried in order (they rate-limit at times).
const IPFS_GATEWAYS = ['https://gateway.pinata.cloud/ipfs/', 'https://ipfs.io/ipfs/', 'https://dweb.link/ipfs/', 'https://w3s.link/ipfs/'];
const argv = process.argv.slice(2);
const owner = Number(argv[argv.indexOf('--owner') + 1]);
if (!Number.isInteger(owner) || owner <= 0) throw new Error('usage: ... --owner <telegram user id>');
const token = process.env.TELEGRAM_BOT_TOKEN;
if (!token) throw new Error('TELEGRAM_BOT_TOKEN missing (set DOTENV_CONFIG_PATH)');
const network = net().network;
const cats = (process.env.VAULT_ALLOWLIST ?? '').split(',').map(c => c.trim().toLowerCase()).filter(c => /^[0-9a-f]{64}$/.test(c));
if (!cats.length) throw new Error('VAULT_ALLOWLIST is empty');

const api = `https://api.telegram.org/bot${token}`;
async function call<T>(method: string, body: Record<string, unknown> | FormData): Promise<T> {
  const r = await fetch(`${api}/${method}`, body instanceof FormData ? { method: 'POST', body } : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json() as { ok: boolean; result: T; description?: string };
  if (!j.ok) throw new Error(`${method}: ${j.description}`);
  return j.result;
}

const map: Record<string, Record<string, string>> = (() => { try { return JSON.parse(readFileSync(MAP_FILE, 'utf-8')); } catch { return {}; } })();
map[network] ??= {};
const me = await call<{ username: string }>('getMe', {});
const setName = `minty_tokens_by_${me.username}`;
const exists = await call<unknown>('getStickerSet', { name: setName }).then(() => true, () => false);
console.log(`Bot @${me.username}, ${network}, set ${setName} (${exists ? 'exists' : 'new'}), ${cats.length} tokens`);

const metas = await fetch(`${CAULDRON_INDEXER[network]}/tokens/list_cached_by_ids?ids=${cats.join(',')}`).then(r => r.json()) as Array<{ token_id: string; display_symbol?: string }>;
let created = exists;
for (const c of cats) {
  const m = metas.find(t => t.token_id === c);
  const label = m?.display_symbol ?? c.slice(0, 8);
  if (map[network][c]) { console.log(`  ${label}: already have ${map[network][c]}`); continue; }
  // BCMR icons are https or ipfs:// (fetched through a public gateway; this is a local admin script).
  const rawIcon = (m as { bcmr?: { uris?: { icon?: unknown } } } | undefined)?.bcmr?.uris?.icon;
  const ipfs = typeof rawIcon === 'string' && /^ipfs:\/\/[A-Za-z0-9./_-]+$/.test(rawIcon) ? rawIcon.slice(7) : null;
  const candidates = ipfs ? IPFS_GATEWAYS.map(g => `${g}${ipfs}`) : [metaFromIndexer(m as never).icon].filter((x): x is string => !!x);
  const urls = candidates.map(u => safeIconUrl(u)).filter((u): u is URL => !!u);
  if (!urls.length) { console.log(`  ${label}: no usable icon, skipped`); continue; }
  let res: Response | null = null;
  for (const u of urls) {
    res = await fetch(u, { signal: AbortSignal.timeout(30_000) }).catch(() => null);
    if (res?.ok && (res.headers.get('content-type') ?? '').startsWith('image/')) break;
    res = null;
  }
  if (!res) { console.log(`  ${label}: icon download failed on every gateway, skipped`); continue; }
  const raw = Buffer.from(await res.arrayBuffer());
  if (raw.length > 4_000_000) { console.log(`  ${label}: icon too large, skipped`); continue; }
  // Exactly 100x100 (Telegram's custom emoji size), transparent padding, PNG.
  const png = await sharp(raw, { animated: false }).resize(100, 100, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer();
  const form = new FormData();
  form.append('user_id', String(owner));
  form.append('name', setName);
  form.append('file0', new Blob([new Uint8Array(png)], { type: 'image/png' }), `${c.slice(0, 8)}.png`);
  const sticker = { sticker: 'attach://file0', format: 'static', emoji_list: ['🪙'] };
  if (!created) {
    form.append('title', 'Minty tokens');
    form.append('sticker_type', 'custom_emoji');
    form.append('stickers', JSON.stringify([sticker]));
    await call('createNewStickerSet', form);
    created = true;
  } else {
    form.append('sticker', JSON.stringify(sticker));
    await call('addStickerToSet', form);
  }
  // The sticker we just added is the last one in the set.
  const set = await call<{ stickers: Array<{ custom_emoji_id?: string }> }>('getStickerSet', { name: setName });
  const id = set.stickers.at(-1)?.custom_emoji_id;
  if (!id) throw new Error('no custom_emoji_id returned');
  map[network][c] = id;
  writeFileSync(MAP_FILE, JSON.stringify(map, null, 2) + '\n');
  console.log(`  ${label}: added ${id}`);
}
console.log(`Done. ${Object.keys(map[network]).length} token emoji in ${MAP_FILE}. Set: https://t.me/addemoji/${setName}`);
