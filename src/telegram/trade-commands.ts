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
//   /orders, /cancel <n|all>       (n = the user's own order number, see db num)
import type { Pool } from '../vault/vendor/pools.js';
import type { Wallet } from '../vault/wallet-record.js';
import { afterFee, platformFeeBps, sellQuote, sellSizes, TRADE_FEE_RESERVE, type ChainCoin, type TokenInfo, type TokenMeta, type ChartRange, type PricePoint, type PoolFee } from '../vault/market.js';
import { TOKEN_COIN_SATS } from '../vault/vendor/wallet.js';
import type { OrderCoin } from '../signer/orders.js';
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
  /**
   * Spot price at the deepest pool; `pools` = every pool, for routed quotes.
   * Reads are shared for a few seconds; 'fresh' = read the chain now (anything
   * that becomes a trade or an order), 'display' = an older cached read is fine (lists).
   */
  price(category: string, mode?: 'fresh' | 'display'): Promise<{ price: number; pool: Pool; pools?: Pool[] } | null>;
  /** Routed quote across the pools (see vault/market.ts quote()). */
  quote(pools: Pool | Pool[], side: 'buy' | 'sell', amount: bigint): { out: bigint; fee?: bigint; priceBefore: number; priceAfter: number; venue?: string; legs?: number; poolFees?: PoolFee[] };
  /** Optional token facts for the trade panel (indexer). */
  tokenInfo?(category: string): Promise<TokenInfo | null>;
  /** Display decimals + icon (published token metadata; decimals 0 when unknown). */
  tokenMeta?(category: string): Promise<TokenMeta>;
  /** Price history for the 📊 chart (indexer, display only). Absent or empty = no chart. */
  priceHistory?(category: string, range: ChartRange): Promise<PricePoint[]>;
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
// ---- On-chain limit orders ----

/** Network fee a take-profit fill pays out of its proceeds (per order coin), reserved in its minimum. */
export const ORDER_FILL_FEE_RESERVE = 2_000n;

/**
 * The on-chain minimum for an order at `trigger` (sats per raw token unit),
 * with the same fee accounting as a spot trade, so the order fills when the
 * market reaches the trigger:
 *   buy:  the BCH a fill can route (amount after Minty's fee, minus the wallet's
 *         token coin and a miner-fee reserve) / trigger  -> min tokens;
 *   sell: tokens x trigger, after Minty's fee and the fill's miner fee -> min sats.
 */
export function orderMinOutFor(side: 'buy' | 'sell', amount: bigint, trigger: number, feeBps: bigint = platformFeeBps()): bigint {
  if (!(trigger > 0)) return 0n;
  if (side === 'buy') {
    // Minty's fee is charged at fill, on what is routed into the pools (the signer sizes it the same way).
    const usable = afterFee(amount - TOKEN_COIN_SATS - TRADE_FEE_RESERVE, feeBps);
    return usable > 0n ? BigInt(Math.floor(Number(usable) / trigger)) : 0n;
  }
  const gross = BigInt(Math.floor(Number(amount) * trigger));
  const net = (gross * 10_000n) / (10_000n + feeBps) - ORDER_FILL_FEE_RESERVE;
  return net > 0n ? net : 0n;
}

export type PlaceOutcome = { ok: true; coins: OrderCoin[]; minOut: bigint } | { ok: false; message: string };

/**
 * Places an on-chain order through the signer (the funds leave the wallet into
 * order coins). buy: `amount` = sats; sell: `amount` = bps of the holding.
 */
export async function placeOnchainOrder(deps: TradeDeps, vault: UserVault, side: 'buy' | 'sell', category: string, amount: bigint, trigger: number): Promise<PlaceOutcome> {
  if (!deps.signer?.placeOrder) return { ok: false, message: 'on-chain orders are not switched on (signer too old)' };
  let minOut: bigint;
  if (side === 'buy') minOut = orderMinOutFor('buy', amount, trigger);
  else {
    const held = tokenCoins(await deps.vaultCoins(vault), category);
    const tokens = sellSizes(held, amount, vault.params.maxSellBps).reduce((t, x) => t + x, 0n);
    if (tokens <= 0n) return { ok: false, message: 'this wallet holds none of that token' };
    const coins = sellSizes(held, amount, vault.params.maxSellBps).filter(x => x > 0n).length;
    minOut = orderMinOutFor('sell', tokens, trigger) - ORDER_FILL_FEE_RESERVE * BigInt(Math.max(0, coins - 1));
  }
  if (minOut <= 0n) return { ok: false, message: 'that order is too small to cover its fees' };
  const r = await deps.signer.placeOrder({ vault: vault.json, side, category, amount: amount.toString(), minOut: minOut.toString() });
  if (!r.ok) return { ok: false, message: explainFailure(r) };
  return { ok: true, coins: r.orders, minOut };
}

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
    case 'bad_price': return "that price is far below the market (it would sell or buy at a giveaway), so it wasn't placed.";
    case 'not_reached': return 'the pools have not reached the order price yet.';
    case 'gone': return 'the order is no longer on-chain (already filled or returned).';
    case 'operator_needs_funding': return "Minty's operator wallet needs a top-up to place take-profit orders. Try again later.";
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
  deps: TradeDeps, ctx: { userId: number; chatId: number; command: string; args: string; vault: UserVault | null; walletId?: number | null },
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
      const [p, dec] = await Promise.all([deps.price(t.category, 'display').catch(() => null), decOf(t.category)]);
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
    const [p, dec] = await Promise.all([deps.price(t.category, 'fresh'), decOf(t.category)]);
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
    if (open.length === 0) return 'No open orders. Try /limit, /dip or /tp.';
    const decs = new Map(await Promise.all([...new Set(open.map(o => o.category))].map(async c => [c, await decOf(c)] as const)));
    return `Open orders:\n${open.map(o => orderLine(book, o, undefined, decs.get(o.category) ?? 0)).join('\n')}\n\nCancel with /cancel <number> or /cancel all`;
  }

  if (ctx.command === 'cancel') {
    if (a[0] === 'all') return `Cancelled ${deps.orders.cancel(ctx.userId, null)} order(s). Locked funds go back to your wallet within a minute.`;
    const id = Number(a[0]);
    if (!Number.isInteger(id) || id <= 0) return 'Usage: /cancel <order number> or /cancel all';
    return deps.orders.cancel(ctx.userId, id) ? `Cancelled order #${id}. Any funds it locked go back to your wallet within a minute.` : `No open order #${id}.`;
  }

  // Orders: /limit, /dip, /tp (/stop is retired and answers with a short note)
  if (deps.orders.list(ctx.userId, 'open').length >= MAX_OPEN_ORDERS) return `You have ${MAX_OPEN_ORDERS} open orders, the maximum. Cancel some first.`;
  const expires = new Date(now + ORDER_TTL_DAYS * 86_400_000).toISOString();
  const base = { user_id: ctx.userId, chat_id: ctx.chatId, wallet_id: ctx.walletId ?? null, expires_at: expires };

  // Limit buys and take-profits are ON-CHAIN: the funds move into an order coin
  // whose contract only releases them at your price (or back to you on cancel).
  const placeLine = (num: number, r: Extract<PlaceOutcome, { ok: true }>) =>
    `Order #${num} placed on-chain (${r.coins.length > 1 ? `${r.coins.length} coins` : r.coins[0].txid.slice(0, 10) + '…'}). Its funds are locked in the order until it fills or you cancel it (/cancel ${num}: back to your wallet).`;

  if (ctx.command === 'stop') return 'Stop-loss orders are not available. Use /limit sell for a take-profit, or sell now with /sell.';

  if (ctx.command === 'limit') {
    const side = a[0];
    if (side !== 'buy' && side !== 'sell') return `Usage:\n/limit buy <token> <${net().unit}> <-10% | @price>\n/limit sell <token> <pct>% <+25% | @price>`;
    const t = resolveToken(book, a[1]);
    if ('error' in t) return t.error;
    const [p, dec] = await Promise.all([deps.price(t.category, 'fresh'), decOf(t.category)]);
    if (!p) return `${t.label} has no pool right now (Cauldron or Guanaco).`;
    // "@5.2" is sats per WHOLE token (what people see); stored per raw unit like every price.
    const typed = parseTrigger(a[3], perWholeToken(p.price, dec));
    if (!typed) return 'Trigger must be like -10%, +25% or @5.2 (sats per token).';
    const trig = { ...typed, price: typed.price / 10 ** dec };
    if (side === 'buy') {
      const sats = parseBchAmount(a[2]);
      if (!sats) return `Usage: /limit buy <token> <${net().unit}> <-10% | @price>`;
      if (sats > params.maxTradeLossSats - 3_000n) return `That's over your vault's per-trade cap (${fmtBch(params.maxTradeLossSats - 3_000n)}).`;
      if (trig.price >= p.price) return `A limit buy waits for the price to drop to it. ${px(trig.price, dec)} isn't below the current ${px(p.price, dec)}; use /buy for now.`;
      const r = await placeOnchainOrder(deps, ctx.vault, 'buy', t.category, sats, trig.price);
      if (!r.ok) return `Not placed: ${r.message}`;
      const id = deps.orders.create({ ...base, side: 'buy', category: t.category, amount: sats.toString(), trigger_price: trig.price, direction: 'below', ref_price: p.price, slippage_bps: 0, kind: 'limit', onchain: JSON.stringify(r.coins) });
      return `Buy ${fmtBch(sats)} of ${t.label} at or below ${px(trig.price, dec)} sats (now ${px(p.price, dec)}). Expires in ${ORDER_TTL_DAYS} days.\n${placeLine(id, r)}`;
    }
    const bps = parsePercent(a[2]);
    if (!bps || bps > params.maxSellBps) return `Usage: /limit sell <token> <pct>% <trigger>, pct up to ${maxSellPct}%`;
    if (trig.price <= p.price) return `A take-profit waits for the price to rise to it. ${px(trig.price, dec)} isn't above the current ${px(p.price, dec)}; use /sell for now.`;
    const r = await placeOnchainOrder(deps, ctx.vault, 'sell', t.category, bps, trig.price);
    if (!r.ok) return `Not placed: ${r.message}`;
    const id = deps.orders.create({ ...base, side: 'sell', category: t.category, amount: bps.toString(), trigger_price: trig.price, direction: 'above', ref_price: p.price, slippage_bps: 0, kind: 'tp', onchain: JSON.stringify(r.coins) });
    return `Sell ${Number(bps) / 100}% of your ${t.label} at or above ${px(trig.price, dec)} sats (now ${px(p.price, dec)}).\n${placeLine(id, r)}`;
  }

  if (ctx.command === 'dip' || ctx.command === 'tp') {
    const t = resolveToken(book, a[0]);
    if ('error' in t) return t.error;
    const levels = parseLevels(a[2]);
    const [p, dec] = await Promise.all([deps.price(t.category, 'fresh'), decOf(t.category)]);
    if (!p) return `${t.label} has no pool right now (Cauldron or Guanaco).`;
    const lines: string[] = [];
    if (ctx.command === 'dip') {
      const sats = parseBchAmount(a[1]);
      if (!sats || !levels || levels.some(l => l >= 100)) return `Usage: /dip <token> <${net().unit} per step> <drops>, e.g. /dip ${EX()} 0.001 10,25,50`;
      if (sats > params.maxTradeLossSats - 3_000n) return `Each step must be under your vault's per-trade cap (${fmtBch(params.maxTradeLossSats - 3_000n)}).`;
      for (const l of levels) {
        const price = p.price * (1 - l / 100);
        const r = await placeOnchainOrder(deps, ctx.vault, 'buy', t.category, sats, price);
        if (!r.ok) { lines.push(`-${l}%: not placed (${r.message})`); break; }
        const id = deps.orders.create({ ...base, side: 'buy', category: t.category, amount: sats.toString(), trigger_price: price, direction: 'below', ref_price: p.price, slippage_bps: 0, kind: 'dip', onchain: JSON.stringify(r.coins) });
        lines.push(`#${id}  -${l}% -> buy ${fmtBch(sats)} at ${px(price, dec)} (on-chain)`);
      }
      return `Buy-the-dip ladder for ${t.label} (now ${px(p.price, dec)}):\n${lines.join('\n')}\n\nFunds for each step are locked in its order until it fills or you /cancel it. /orders`;
    }
    const bps = parsePercent(a[1]);
    if (!bps || !levels || bps > params.maxSellBps) return `Usage: /tp <token> <pct per step>% <rises>, e.g. /tp ${EX()} 25% 25,50,100 (pct up to ${maxSellPct}%)`;
    for (const l of levels) {
      const price = p.price * (1 + l / 100);
      const r = await placeOnchainOrder(deps, ctx.vault, 'sell', t.category, bps, price);
      if (!r.ok) { lines.push(`+${l}%: not placed (${r.message})`); break; }
      const id = deps.orders.create({ ...base, side: 'sell', category: t.category, amount: bps.toString(), trigger_price: price, direction: 'above', ref_price: p.price, slippage_bps: 0, kind: 'tp', onchain: JSON.stringify(r.coins) });
      lines.push(`#${id}  +${l}% -> sell ${Number(bps) / 100}% of the rest at ${px(price, dec)} (on-chain)`);
    }
    return `Take-profit ladder for ${t.label} (now ${px(p.price, dec)}):\n${lines.join('\n')}\n\n/orders`;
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

export function triggered(o: TelegramOrderRow, price: number): boolean {
  return o.direction === 'below' ? price <= o.trigger_price : price >= o.trigger_price;
}

export { tradeDoneText };
