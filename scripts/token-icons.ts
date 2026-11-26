// Token icons + Minty's logo for the public stats page.
//
// For every token on the reviewed list (VAULT_ALLOWLIST) that publishes an icon
// (BCMR, via Cauldron's indexer): download it once and save a small WebP in
// assets/tokens/<category>.webp (committed). Minty's logo (assets/minty.webp) is
// the MINTY token's icon. The bot serves these files as they are and never
// fetches icon URLs itself. Re-run when the list changes; existing files are kept
// unless --force.
//
//   npm install --no-save sharp@0.35.5
//   DOTENV_CONFIG_PATH=.env.mainnet npx tsx scripts/token-icons.ts [--force]
import 'dotenv/config';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { net } from '../src/network.js';
import { CAULDRON_INDEXER } from '../src/vault/vendor/discovery.js';
import { downloadTokenIcon, type IndexerToken } from './lib/token-icon.js';

type SharpFn = (input: Buffer, o?: { animated?: boolean; density?: number }) => { resize(w: number, h: number, o: unknown): { webp(o: unknown): { toBuffer(): Promise<Buffer> } } };
const sharp: SharpFn = await import('sharp' as string).then(m => (m as { default: SharpFn }).default).catch(() => {
  throw new Error('install the image library first: npm install --no-save sharp@0.35.5');
});
const MINTY = '7cb1787c32ad10ffc21bbf543c4514984e1f6593f7a0f9b9487af51a824fc37a';
const force = process.argv.includes('--force');
const network = net().network;
const cats = (process.env.VAULT_ALLOWLIST ?? '').split(',').map(c => c.trim().toLowerCase()).filter(c => /^[0-9a-f]{64}$/.test(c));
if (!cats.length) throw new Error('VAULT_ALLOWLIST is empty');
if (network === 'mainnet' && !cats.includes(MINTY)) cats.push(MINTY);
mkdirSync('assets/tokens', { recursive: true });

const metas = await fetch(`${CAULDRON_INDEXER[network]}/tokens/list_cached_by_ids?ids=${cats.join(',')}`).then(r => r.json()) as IndexerToken[];
const small = (raw: Buffer, px: number) =>
  sharp(raw, { animated: false, density: 300 }).resize(px, px, { fit: 'cover', background: { r: 0, g: 0, b: 0, alpha: 0 } }).webp({ quality: 86 }).toBuffer();

for (const c of cats) {
  const m = metas.find(t => t.token_id === c);
  const label = m?.display_symbol ?? c.slice(0, 8);
  const file = `assets/tokens/${c}.webp`;
  const logo = c === MINTY;
  if (!force && existsSync(file) && (!logo || existsSync('assets/minty.webp'))) { console.log(`  ${label}: have it`); continue; }
  const icon = await downloadTokenIcon(m);
  if ('skip' in icon) { console.log(`  ${label}: ${icon.skip}, skipped`); continue; }
  // 96 px: sharp at 2x of the largest size the page shows (40 px).
  writeFileSync(file, await small(icon.bytes, 96));
  if (logo) writeFileSync('assets/minty.webp', await small(icon.bytes, 256));
  console.log(`  ${label}: saved${logo ? ' (+ logo)' : ''}`);
}
console.log('Done. Commit assets/.');
