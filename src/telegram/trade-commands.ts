// Vault trading from Telegram (DM only; chipnet or mainnet, see src/network.ts). Plain code, never the
// LLM. Minty never signs: it quotes from the chain, asks the user to confirm,
// then sends a trade INTENT to the signer process (src/signer/), which re-reads
// the chain, applies its own policy and signs. The vault covenant caps the rest.
//
//   /tokens                          tradable tokens + prices
//   /price <token>
//   /buy <token> <tBCH>              quote, then /confirm
//   /sell <token> <pct>%             quote, then /confirm (max = vault sell cap)
//   /limit buy <token> <tBCH> <-10% | @price>
//   /limit sell <token> <pct>% <+25% | -20% | @price>
//   /dip <token> <tBCH each> 10,25,50        buy ladder below the current price
//   /tp <token> <pct each>% 25,50,100        take-profit ladder above
//   /stop <token> <pct>% <drop>              stop loss, e.g. /stop ${EX()} 50% 20
//   /orders, /cancel <n|all>       (n = the user's own order number, see db num)
import type { Pool } from '../vault/vendor/pools.js';
import type { Wallet } from '../vault/wallet-record.js';
import { sellQuote, type ChainCoin, type TokenInfo, type TokenMeta } from '../vault/market.js';
import type { Money } from './fiat.js';
import type { SignerClient } from '../vault/signer-client.js';
import type { TradeRequest, TradeResult } from '../signer/policy.js';
import type { TelegramOrderRow } from '../db/index.js';
import {
  fmtBch, fmtInt, fmtPrice, fmtTokens, parseBchAmount, parseLevels, parsePercent, parseTrigger, perWholeToken, shortCat,
} from './trade-parse.js';
import { net } from '../network.js';

/** Token name used in usage examples: chipnet's TEST, a placeholder on mainnet. */
const EX = () => (net().testCoins ? 'TEST' : 'TOKEN');

export const TRADE_COMMANDS = new Set(['tokens', 'price', 'buy', 'sell', 'confirm', 'limit', 'dip', 'tp', 'stop', 'orders', 'cancel']);

export const DEFAULT_SLIPPAGE_BPS = 200;   // market + limit orders: 2%
export const STOP_SLIPPAGE_BPS = 1000;     // stop losses: 10% (they must fill in a falling market)
export const ORDER_TTL_DAYS = 7;
export const MAX_OPEN_ORDERS = 20;
const CONFIRM_TTL_MS = 2 * 60_000;

export interface TokenBook {
  /** Allowlisted categories with optional short names. */
  list: Array<{ category: string; name: string | null }>;
}

export function resolveToken(book: TokenBook, input: string | undefined): { category: string; label: string } | { error: string } {
  if (!input) return { error: 'Which token? See /tokens.' };
  const q = input.trim().toLowerCase();
  const byName = book.list.find(t => t.name?.toLowerCase() === q);
  if (byName) return { category: byName.category, label: byName.name! };
  if (!/^[0-9a-f]{4,64}$/.test(q)) return { error: `I don't know "${input}". See /tokens.` };
  const hits = book.list.filter(t => t.category.startsWith(q));
  if (hits.length === 0) return { error: `"${input}" isn't on the tradable list. See /tokens.` };
  if (hits.length > 1) return { error: `"${input}" matches more than one token, type more characters.` };
  return { category: hits[0].category, label: hits[0].name ?? shortCat(hits[0].category) };
}

export interface TradeDeps {
  tokens: TokenBook;
  /** Spot price at the deepest pool; `pools` = every pool, for routed quotes. */
  price(category: string): Promise<{ price: number; pool: Pool; pools?: Pool[] } | null>;
  /** Routed quote across the pools (see vault/market.ts quote()). */
  quote(pools: Pool | Pool[], side: 'buy' | 'sell', amount: bigint): { out: bigint; fee?: bigint; priceBefore: number; priceAfter: number; venue?: string; legs?: number };
  /** Optional token facts for the trade panel (indexer). */
  tokenInfo?(category: string): Promise<TokenInfo | null>;
  /** Display decimals + icon (published token metadata; decimals 0 when unknown). */
  tokenMeta?(category: string): Promise<TokenMeta>;
  /** Icon to show for a token: our stored copy (reviewed tokens) or its own https icon; null = none. */
  iconFor?(category: string, ownIcon: string | null): string | null;
  vaultCoins(v: UserVault): Promise<ChainCoin[]>;
  signer: SignerClient | null;
  orders: {
    create(o: Omit<TelegramOrderRow, 'id' | 'num' | 'status' | 'note' | 'txid' | 'created_at' | 'updated_at'>): number;
    list(userId: number, status: TelegramOrderRow['status'] | 'all'): TelegramOrderRow[];
    /** By the user's own order number (null = all open). */
    cancel(userId: number, num: number | null): number;
  };
  now?: () => number;
}

/** A user's vault, either version. */
export type UserVault = Wallet;

type Pending = { req: TradeRequest; expires: number };
const pending = new Map<number, Pending>();

const label = (book: TokenBook, c: string) => book.list.find(t => t.category === c)?.name ?? shortCat(c);

/** Token amounts of every (fungible) coin of `category` in the wallet: a % sell is sized on all of them. */
export function tokenCoins(coins: ChainCoin[], category: string): bigint[] {
  return coins.filter(c => c.token?.category === category && !c.token.nft).map(c => c.token!.amount);
}

function applySlip(x: bigint, bps: number): bigint {
  return (x * BigInt(10000 - bps)) / 10000n;
}

/** Plain-language reason for a signer refusal. */
export function explainFailure(r: Extract<TradeResult, { ok: false }>): string {
  switch (r.code) {
    case 'budget': return `your vault's trading budget for today is used up (${r.message}). It resets 24 hours after the window started; see /limits.`;
    case 'locktime':
    case 'stale_coin': return 'the network was a moment behind, try again in a few seconds.';
    case 'no_state': return "your vault is still being set up on-chain, try again in a few seconds.";
    case 'slippage': return 'the price moved past your limit, nothing was traded.';
    case 'not_allowed': return "this wallet only trades tokens on Minty's top list, and this one isn't on it. Make a wallet with 'Any token' (🛠 Custom) to trade it.";
    case 'allowlist_mismatch': return 'your wallet was made with a token list the signer no longer knows. Withdraw, archive it, and create a new wallet.';
    case 'signer_unreachable': return 'the trading signer is offline right now. Try again shortly.';
    case 'no_tokens': return "your vault doesn't hold that token.";
    case 'no_coin': return `this Smart Wallet has no free BCH right now. Deposit some ${net().unit} to it.`;
    case 'too_small': return `not enough BCH in one vault coin (${r.message}).`;
    case 'paused': return "Minty's safety switch has paused all trading while we check something. Your funds are safe and withdrawals still work.";
    case 'wallet_rate': return 'this wallet traded unusually much in the last hour, so trading is held for a bit as a safety check. Withdrawals still work.';
    default: return r.message;
  }
}

/** `dec` = the token's display decimals (raw units stay internal). */
function tradeDoneText(book: TokenBook, r: Extract<TradeResult, { ok: true }>, dec = 0): string {
  const tok = label(book, r.category);
  const what = r.side === 'buy'
    ? `Bought ${fmtTokens(BigInt(r.tokens), dec)} ${tok} for ${fmtBch(BigInt(r.sats))}`
    : `Sold ${fmtTokens(BigInt(r.tokens), dec)} ${tok} for ${fmtBch(BigInt(r.sats))}`;
  const via = r.venues?.length ? ` via ${r.venues.join(' + ')}${r.txids && r.txids.length > 1 ? ` (${r.txids.length} txs)` : ''}` : '';
  return `${what}${via} (network fee ${r.minerFee} sats${r.platformFee && r.platformFee !== '0' ? `, Minty fee ${r.platformFee} sats` : ''}${r.protocolFee && r.protocolFee !== '0' ? `, DEX protocol fee ${r.protocolFee} sats` : ''}).${r.partial ? ' Partly filled: the rest was not traded.' : ''} Price ${fmtPrice(perWholeToken(r.priceBefore, dec))} -> ${fmtPrice(perWholeToken(r.priceAfter, dec))}.\n${net().explorerTx}${r.txid}`;
}

export async function handleTradeCommand(
  deps: TradeDeps, ctx: { userId: number; chatId: number; command: string; args: string; vault: UserVault | null },
): Promise<string> {
  const now = deps.now?.() ?? Date.now();
  const a = ctx.args.trim().split(/\s+/).filter(Boolean);
  const book = deps.tokens;
  // People read and type whole tokens and prices per whole token; orders, the
  // signer and the chain stay in raw units.
  const decOf = async (c: string) => (await deps.tokenMeta?.(c).catch(() => null))?.decimals ?? 0;
  const px = (raw: number, dec: number) => fmtPrice(perWholeToken(raw, dec));

  if (ctx.command === 'tokens') {
    const lines = await Promise.all(book.list.map(async t => {
      const [p, dec] = await Promise.all([deps.price(t.category).catch(() => null), decOf(t.category)]);
      return `${t.name ?? shortCat(t.category)}  ${p ? `${px(p.price, dec)} sats/token` : 'no pool'}  (${t.category.slice(0, 12)}…)`;
    }));
    return `Tradable tokens (${net().network}, prices from Cauldron):\n${lines.join('\n')}\n\nUse the name or the first characters of the id, e.g. /price ${book.list[0]?.name ?? book.list[0]?.category.slice(0, 6) ?? ''}`;
  }

  if (ctx.command === 'price') {
    const t = resolveToken(book, a[0]);
    if ('error' in t) return t.error;
    const [p, dec] = await Promise.all([deps.price(t.category), decOf(t.category)]);
    return p ? `${t.label}: ${px(p.price, dec)} sats per token (deepest pool: ${fmtBch(p.pool.utxo.satoshis)})` : `${t.label} has no pool right now (Cauldron or Guanaco).`;
  }

  if (!ctx.vault) return `You need a vault first: /vault ${net().prefix}:your_address`;
  if (!deps.signer) return 'Trading is not switched on yet (no signer configured).';
  const { params, json } = ctx.vault;
  const maxSellPct = Number(params.maxSellBps) / 100;

  if (ctx.command === 'confirm') {
    const p = pending.get(ctx.userId);
    pending.delete(ctx.userId);
    if (!p || p.expires < now) return 'Nothing to confirm (quotes expire after 2 minutes). Send /buy or /sell again.';
    const r = await deps.signer.trade(p.req);
    return r.ok ? tradeDoneText(book, r, await decOf(r.category)) : `Not traded: ${explainFailure(r)}`;
  }

  if (ctx.command === 'buy' || ctx.command === 'sell') {
    const t = resolveToken(book, a[0]);
    if ('error' in t) return t.error;
    const [p, dec] = await Promise.all([deps.price(t.category), decOf(t.category)]);
    if (!p) return `${t.label} has no pool right now (Cauldron or Guanaco).`;
    if (ctx.command === 'buy') {
      const sats = parseBchAmount(a[1]);
      if (!sats) return `Usage: /buy <token> <${net().unit} amount>, e.g. /buy ${EX()} 0.001`;
      if (sats > params.maxTradeLossSats - 3_000n) return `That's over your vault's per-trade cap (${fmtBch(params.maxTradeLossSats - 3_000n)} incl. fees).`;
      const q = deps.quote(p.pools ?? p.pool, 'buy', sats);
      const minOut = applySlip(q.out, DEFAULT_SLIPPAGE_BPS);
      pending.set(ctx.userId, { req: { vault: json, side: 'buy', category: t.category, amount: sats.toString(), minOut: minOut.toString() }, expires: now + CONFIRM_TTL_MS });
      return `Quote: ${fmtBch(sats)} -> about ${fmtTokens(q.out, dec)} ${t.label} (at least ${fmtTokens(minOut, dec)}, 2% slippage).
Price ${px(q.priceBefore, dec)} -> ${px(q.priceAfter, dec)} after your buy. Route: ${q.venue ?? 'Cauldron'}.${q.fee ? ` Includes Minty's 1% fee (${fmtInt(q.fee)} sats).` : ''} Plus a network fee of ~1,200 sats${q.legs && q.legs > 1 ? ` (all ${q.legs} pools in one transaction)` : ''}.

Send /confirm within 2 minutes to buy.`;
    }
    const bps = parsePercent(a[1]);
    if (!bps) return `Usage: /sell <token> <percent>%, e.g. /sell ${EX()} 25% (max ${maxSellPct}% per trade)`;
    if (bps > params.maxSellBps) return `Your vault sells at most ${maxSellPct}% of a holding per trade. Try /sell ${a[0]} ${maxSellPct}%`;
    const coins = tokenCoins(await deps.vaultCoins(ctx.vault), t.category);
    const held = coins.reduce((s, x) => s + x, 0n);
    if (held === 0n) return `Your vault holds no ${t.label}.`;
    // Quote exactly what the signer will plan (same coin split, a miner fee per tx).
    const sq = sellQuote(p.pools ?? p.pool, coins, bps, params.maxSellBps);
    if (!sq) return 'That rounds to zero tokens.';
    const { tokens, display: q } = sq;
    if (sq.out <= 0n) return `Selling ${fmtTokens(tokens, dec)} ${t.label} would not cover the network fee. Try a bigger amount.`;
    const minOut = applySlip(sq.out, DEFAULT_SLIPPAGE_BPS);
    pending.set(ctx.userId, { req: { vault: json, side: 'sell', category: t.category, amount: bps.toString(), amountKind: 'bps', minOut: minOut.toString() }, expires: now + CONFIRM_TTL_MS });
    return `Quote: sell ${fmtTokens(tokens, dec)} of your ${fmtTokens(held, dec)} ${t.label} -> about ${fmtBch(sq.out)} (at least ${fmtBch(minOut)}, 2% slippage).
Price ${px(q.priceBefore, dec)} -> ${px(q.priceAfter, dec)}. Route: ${q.venue ?? 'Cauldron'}.${q.fee ? ` After Minty's 1% fee (${fmtInt(q.fee)} sats)` : ''}${sq.txs > 1 ? ` and network fees (${sq.txs} transactions, one per coin)` : ' and the network fee'}.

Send /confirm within 2 minutes to sell.`;
  }

  if (ctx.command === 'orders') {
    const open = deps.orders.list(ctx.userId, 'open');
    if (open.length === 0) return 'No open orders. Try /limit, /dip, /tp or /stop.';
    const decs = new Map(await Promise.all([...new Set(open.map(o => o.category))].map(async c => [c, await decOf(c)] as const)));
    return `Open orders:\n${open.map(o => orderLine(book, o, undefined, decs.get(o.category) ?? 0)).join('\n')}\n\nCancel with /cancel <number> or /cancel all`;
  }

  if (ctx.command === 'cancel') {
    if (a[0] === 'all') return `Cancelled ${deps.orders.cancel(ctx.userId, null)} order(s).`;
    const id = Number(a[0]);
    if (!Number.isInteger(id) || id <= 0) return 'Usage: /cancel <order number> or /cancel all';
    return deps.orders.cancel(ctx.userId, id) ? `Cancelled order #${id}.` : `No open order #${id}.`;
  }

  // Orders: /limit, /dip, /tp, /stop
  if (deps.orders.list(ctx.userId, 'open').length >= MAX_OPEN_ORDERS) return `You have ${MAX_OPEN_ORDERS} open orders, the maximum. Cancel some first.`;
  const expires = new Date(now + ORDER_TTL_DAYS * 86_400_000).toISOString();
  const base = { user_id: ctx.userId, chat_id: ctx.chatId, expires_at: expires };

  if (ctx.command === 'limit') {
    const side = a[0];
    if (side !== 'buy' && side !== 'sell') return `Usage:\n/limit buy <token> <${net().unit}> <-10% | @price>\n/limit sell <token> <pct>% <+25% | -20% | @price>`;
    const t = resolveToken(book, a[1]);
    if ('error' in t) return t.error;
    const [p, dec] = await Promise.all([deps.price(t.category), decOf(t.category)]);
    if (!p) return `${t.label} has no pool right now (Cauldron or Guanaco).`;
    // "@5.2" is sats per WHOLE token (what people see); stored per raw unit like every price.
    const typed = parseTrigger(a[3], perWholeToken(p.price, dec));
    if (!typed) return 'Trigger must be like -10%, +25% or @5.2 (sats per token).';
    const trig = { ...typed, price: typed.price / 10 ** dec };
    if (side === 'buy') {
      const sats = parseBchAmount(a[2]);
      if (!sats) return `Usage: /limit buy <token> <${net().unit}> <-10% | @price>`;
      if (sats > params.maxTradeLossSats - 3_000n) return `That's over your vault's per-trade cap (${fmtBch(params.maxTradeLossSats - 3_000n)}).`;
      if (trig.price >= p.price) return `A limit buy triggers when the price drops to it. ${px(trig.price, dec)} isn't below the current ${px(p.price, dec)}; use /buy for now.`;
      const id = deps.orders.create({ ...base, side: 'buy', category: t.category, amount: sats.toString(), trigger_price: trig.price, direction: 'below', ref_price: p.price, slippage_bps: DEFAULT_SLIPPAGE_BPS, kind: 'limit' });
      return `Order #${id}: buy ${fmtBch(sats)} of ${t.label} when the price is at or below ${px(trig.price, dec)} sats (now ${px(p.price, dec)}). Expires in ${ORDER_TTL_DAYS} days. /orders`;
    }
    const bps = parsePercent(a[2]);
    if (!bps || bps > params.maxSellBps) return `Usage: /limit sell <token> <pct>% <trigger>, pct up to ${maxSellPct}%`;
    const dir = trig.price > p.price ? 'above' : 'below';
    const kind = dir === 'above' ? 'limit' : 'stop';
    const id = deps.orders.create({ ...base, side: 'sell', category: t.category, amount: bps.toString(), trigger_price: trig.price, direction: dir, ref_price: p.price, slippage_bps: dir === 'above' ? DEFAULT_SLIPPAGE_BPS : STOP_SLIPPAGE_BPS, kind });
    return `Order #${id}: sell ${Number(bps) / 100}% of your ${t.label} when the price is ${dir === 'above' ? 'at or above' : 'at or below'} ${px(trig.price, dec)} sats (now ${px(p.price, dec)}). /orders`;
  }

  if (ctx.command === 'dip' || ctx.command === 'tp') {
    const t = resolveToken(book, a[0]);
    if ('error' in t) return t.error;
    const levels = parseLevels(a[2]);
    const [p, dec] = await Promise.all([deps.price(t.category), decOf(t.category)]);
    if (!p) return `${t.label} has no pool right now (Cauldron or Guanaco).`;
    if (ctx.command === 'dip') {
      const sats = parseBchAmount(a[1]);
      if (!sats || !levels || levels.some(l => l >= 100)) return `Usage: /dip <token> <${net().unit} per step> <drops>, e.g. /dip ${EX()} 0.001 10,25,50`;
      if (sats > params.maxTradeLossSats - 3_000n) return `Each step must be under your vault's per-trade cap (${fmtBch(params.maxTradeLossSats - 3_000n)}).`;
      const ids = levels.map(l => deps.orders.create({ ...base, side: 'buy', category: t.category, amount: sats.toString(), trigger_price: p.price * (1 - l / 100), direction: 'below', ref_price: p.price, slippage_bps: DEFAULT_SLIPPAGE_BPS, kind: 'dip' }));
      return `Buy-the-dip ladder for ${t.label} (now ${px(p.price, dec)}):\n${levels.map((l, i) => `#${ids[i]}  -${l}% -> buy ${fmtBch(sats)} at ${px(p.price * (1 - l / 100), dec)}`).join('\n')}\n\nEach step needs its own confirmed vault coin moment (one trade per coin per block). /orders`;
    }
    const bps = parsePercent(a[1]);
    if (!bps || !levels || bps > params.maxSellBps) return `Usage: /tp <token> <pct per step>% <rises>, e.g. /tp ${EX()} 25% 25,50,100 (pct up to ${maxSellPct}%)`;
    const ids = levels.map(l => deps.orders.create({ ...base, side: 'sell', category: t.category, amount: bps.toString(), trigger_price: p.price * (1 + l / 100), direction: 'above', ref_price: p.price, slippage_bps: DEFAULT_SLIPPAGE_BPS, kind: 'tp' }));
    return `Take-profit ladder for ${t.label} (now ${px(p.price, dec)}):\n${levels.map((l, i) => `#${ids[i]}  +${l}% -> sell ${Number(bps) / 100}% of holding at ${px(p.price * (1 + l / 100), dec)}`).join('\n')}\n\n/orders`;
  }

  if (ctx.command === 'stop') {
    const t = resolveToken(book, a[0]);
    if ('error' in t) return t.error;
    const bps = parsePercent(a[1]);
    const drop = Number((a[2] ?? '').replace(/^-/, '').replace(/%$/, ''));
    if (!bps || bps > params.maxSellBps || !(drop > 0 && drop < 100)) return `Usage: /stop <token> <pct to sell>% <drop %>, e.g. /stop ${EX()} 50% 20 (pct up to ${maxSellPct}%)`;
    const [p, dec] = await Promise.all([deps.price(t.category), decOf(t.category)]);
    if (!p) return `${t.label} has no pool right now (Cauldron or Guanaco).`;
    const trig = p.price * (1 - drop / 100);
    const id = deps.orders.create({ ...base, side: 'sell', category: t.category, amount: bps.toString(), trigger_price: trig, direction: 'below', ref_price: p.price, slippage_bps: STOP_SLIPPAGE_BPS, kind: 'stop' });
    return `Order #${id}: stop loss, sell ${Number(bps) / 100}% of your ${t.label} if the price falls to ${px(trig, dec)} sats (-${drop}%, now ${px(p.price, dec)}). Fills with up to 10% slippage so it can still exit in a fast drop. /orders`;
  }

  return 'Unknown trading command.';
}

/** One order as text. `m` shows prices in the user's display currency (default: sats). */
export function orderLine(book: TokenBook, o: TelegramOrderRow, m?: Pick<Money, 'px'>, dec = 0): string {
  const tok = label(book, o.category);
  const px = (raw: number) => { const p = perWholeToken(raw, dec); return m ? m.px(p) : `${fmtPrice(p)} sats`; };
  if (o.kind === 'alert') return `#${o.num} 🔔 alert: ${tok} ${o.direction === 'below' ? '<=' : '>='} ${px(o.trigger_price)}`;
  const what = o.side === 'buy' ? `buy ${fmtBch(BigInt(o.amount))}` : `sell ${Number(o.amount) / 100}%`;
  const cond = `${o.direction === 'below' ? '<=' : '>='} ${px(o.trigger_price)}`;
  return `#${o.num} ${o.kind}: ${what} ${tok} when ${cond}${o.note ? ` (${o.note})` : ''}`;
}

// ---- Order execution (used by the watcher) ----

/**
 * Decides whether a triggered order can go now, and with what minimum output.
 * Returns null when the trade would fill worse than the order allows (keep it open).
 */
export function orderMinOut(o: TelegramOrderRow, pool: Pool | Pool[], quote: TradeDeps['quote'], heldCoins: bigint[], maxSellBps: bigint = 10_000n): { req: Omit<TradeRequest, 'vault'>; expectedOut: bigint } | { skip: string } {
  if (o.side === 'buy') {
    const sats = BigInt(o.amount);
    const q = quote(pool, 'buy', sats);
    // Never pay more than trigger price + slippage on average, even if impact is big.
    const limitTokens = BigInt(Math.floor(Number(sats) / (o.trigger_price * (1 + o.slippage_bps / 10000))));
    const minOut = applySlip(q.out, o.slippage_bps) > limitTokens ? applySlip(q.out, o.slippage_bps) : limitTokens;
    if (q.out < minOut) return { skip: 'price impact too high at this size, waiting' };
    return { req: { side: 'buy', category: o.category, amount: o.amount, minOut: minOut.toString() }, expectedOut: q.out };
  }
  // Sized and priced exactly as the signer plans it (coin split, a miner fee per tx).
  const sq = sellQuote(pool, heldCoins, BigInt(o.amount), maxSellBps);
  if (!sq) return { skip: 'no tokens to sell' };
  const { tokens } = sq;
  const q = { out: sq.out };
  if (q.out <= 0n) return { skip: 'too small to cover the network fee, waiting' };
  let minOut = applySlip(q.out, o.slippage_bps);
  if (o.direction === 'above') {
    const floor = BigInt(Math.floor(Number(tokens) * o.trigger_price * (1 - o.slippage_bps / 10000)));
    if (q.out < floor) return { skip: 'price impact too high at this size, waiting' };
    if (floor > minOut) minOut = floor;
  }
  return { req: { side: 'sell', category: o.category, amount: o.amount, amountKind: 'bps', minOut: minOut.toString() }, expectedOut: q.out };
}

export function triggered(o: TelegramOrderRow, price: number): boolean {
  return o.direction === 'below' ? price <= o.trigger_price : price >= o.trigger_price;
}

export { tradeDoneText };
