// Limit-order watcher: every tick, checks open orders against the live
// Cauldron price and sends triggered ones to the signer. Plain code, no LLM.
//
// Rules:
//  - one price read per token per tick (from the deepest pool, read on-chain);
//  - at most one fill per wallet per tick (a fill changes the wallet's coins);
//  - retryable refusals (slippage, budget, signer offline) keep the order
//    open with a note; anything else fails the order and tells the user.
import type { TelegramOrderRow } from '../db/index.js';
import type { TradeResult } from '../signer/policy.js';
import { orderLine, triggered, type TradeDeps, type UserVault } from './trade-commands.js';
import { fmtBch, fmtPrice, fmtTokens, perWholeToken } from './trade-parse.js';
import { net } from '../network.js';
import { escapeHtml } from './api.js';
import type { Money } from './fiat.js';
import type { OrderCoin } from '../signer/orders.js';

// 'budget': the on-chain window resets, so the order waits instead of failing.
// Consecutive ticks each order has been triggered (in memory; a restart just re-confirms).
const armed = new Map<number, number>();
/** Test helper. */
export function resetArmed() { armed.clear(); }

/** Display decimals for notices (raw units stay internal). */
const decOfOrder = async (d: { tokenMeta?: TradeDeps['tokenMeta'] }, c: string) => (await d.tokenMeta?.(c).catch(() => null))?.decimals ?? 0;
const RETRYABLE = new Set(['slippage', 'signer_unreachable', 'broadcast_failed', 'no_pool', 'daily_limit', 'budget', 'locktime', 'stale_coin', 'no_state', 'paused', 'wallet_rate']);

const tokenName = (d: Pick<WatcherDeps, 'tokens'>, c: string) => d.tokens.list.find(t => t.category === c)?.name ?? c.slice(0, 8);

export interface WatcherDeps extends Pick<TradeDeps, 'tokens' | 'price' | 'quote' | 'vaultCoins' | 'signer' | 'tokenMeta'> {
  open(): TelegramOrderRow[];
  /** Closed orders whose on-chain coins still have to go back to the wallet. */
  closing?(): TelegramOrderRow[];
  update(id: number, patch: { status?: TelegramOrderRow['status']; note?: string | null; txid?: string | null; onchain?: string | null }): void;
  /** The order's wallet (orders made before multi-wallet have none: use the active one). */
  vaultFor(userId: number, walletId?: number | null): UserVault | null;
  notify(chatId: number, text: string): Promise<void>;
  /** Same, as Telegram HTML (fill notices: bold name, linked transaction). Falls back to notify. */
  notifyHtml?(chatId: number, html: string): Promise<void>;
  now?: () => number;
  /** Consecutive triggered ticks before a trading order fires (default 2; 1 = immediately). */
  confirmTicks?: number;
  /** The user's display currency (prices / amounts in notices); BCH when absent. */
  money?(userId: number): Promise<Money>;
}

/**
 * The fill notice (HTML), kept short: what came in, the average price it
 * filled at, all fees in one number, a link. Buys: the tokens received for the
 * BCH the order locked. Sells: the BCH that reached the wallet after fees.
 */
export function orderFilledText(o: TelegramOrderRow, r: Extract<TradeResult, { ok: true }>, name: string, dec: number, m?: Money): string {
  const n = `<b>${escapeHtml(name)}</b>`;
  const amt = (sats: bigint) => `${fmtBch(sats)}${m ? m.approx(sats) : ''}`;
  const tokens = fmtTokens(BigInt(r.tokens), dec);
  const line = r.side === 'buy'
    ? `+${tokens} ${n} for ${amt(BigInt(o.amount))}`
    : `Sold ${tokens} ${n} → +${amt(BigInt(r.vaultSatsDelta))}`;
  // Average fill price: BCH through the pools per token (fees excluded, shown apart).
  const avg = Number(r.tokens) > 0 && Number(r.sats) > 0 ? Number(r.sats) / Number(r.tokens) : 0;
  const px = avg > 0 ? (m ? m.pxShort(perWholeToken(avg, dec)) : `${fmtPrice(perWholeToken(avg, dec))} sats`) : '';
  const fees = [r.platformFee, r.minerFee, r.protocolFee].reduce((t, x) => t + BigInt(x ?? '0'), 0n);
  const title = `${o.kind === 'tp' ? 'Take-profit' : 'Limit buy'} #${o.num} filled`;
  return `✅ <b>${title}</b>\n${line}\n${px ? `Price ${px} · ` : ''}fees ${Number(fees).toLocaleString('en-US')} sats\n<a href="${net().explorerTx}${r.txid}">View transaction</a>${m && net().testCoins ? m.note() : ''}`;
}

const coinsOf = (o: TelegramOrderRow): OrderCoin[] => { try { return o.onchain ? JSON.parse(o.onchain) as OrderCoin[] : []; } catch { return []; } };

export async function runOrderTick(d: WatcherDeps): Promise<{ checked: number; filled: number }> {
  const now = d.now?.() ?? Date.now();
  const orders = d.open();
  const prices = new Map<string, Awaited<ReturnType<TradeDeps['price']>>>();
  // One fill per wallet per tick: a fill changes the wallet's coins.
  const busyUsers = new Set<string>();
  let filled = 0;

  for (const o of orders) {
    if (Date.parse(o.expires_at) <= now) {
      // Its coins (if any) go back to the wallet in the closing pass below.
      d.update(o.id, { status: 'expired', note: null });
      await d.notify(o.chat_id, `Order expired: ${orderLine(d.tokens, o, undefined, await decOfOrder(d, o.category))}${coinsOf(o).length ? '. Its funds go back to your wallet.' : ''}`).catch(() => undefined);
      continue;
    }
    // Retired: stop-losses, and trading orders made before orders went on-chain.
    if (o.kind === 'stop' || (o.kind !== 'alert' && o.onchain == null)) {
      d.update(o.id, { status: 'cancelled', note: 'retired' });
      await d.notify(o.chat_id, o.kind === 'stop'
        ? `Order #${o.num} (stop loss ${tokenName(d, o.category)}) was closed: stop-loss orders are no longer offered. Nothing was traded.`
        : `Order #${o.num} (${o.kind} ${tokenName(d, o.category)}) was closed: limit orders now live on-chain with their funds locked in. Nothing was traded; place it again to use the new kind.`).catch(() => undefined);
      continue;
    }
    if (busyUsers.has(`${o.user_id}:${o.wallet_id ?? 0}`) || !d.signer) continue;

    if (!prices.has(o.category)) prices.set(o.category, await d.price(o.category).catch(() => null));
    const p = prices.get(o.category);
    if (!p || !triggered(o, p.price)) { armed.delete(o.id); continue; }
    // A trading order fires only if its trigger also held on the previous tick
    // (~20 s apart), so a one-block spike can't trip it. Once confirmed it stays
    // armed while the trigger holds.
    if (o.kind !== 'alert' && (d.confirmTicks ?? 2) > 1) {
      const n = Math.min((armed.get(o.id) ?? 0) + 1, d.confirmTicks ?? 2);
      armed.set(o.id, n);
      if (n < (d.confirmTicks ?? 2)) {
        if (o.note !== 'triggered, confirming on the next check') d.update(o.id, { note: 'triggered, confirming on the next check' });
        continue;
      }
    }

    // Price alerts never trade: message the user and close.
    if (o.kind === 'alert') {
      armed.delete(o.id);
      d.update(o.id, { status: 'filled', note: null });
      const dec = await decOfOrder(d, o.category);
      const px = (raw: number) => fmtPrice(perWholeToken(raw, dec));
      await d.notify(o.chat_id, `🔔 Alert #${o.num} hit: ${d.tokens.list.find(t => t.category === o.category)?.name ?? o.category.slice(0, 8)} is now ${px(p.price)} sats/token (target ${o.direction === 'below' ? '<=' : '>='} ${px(o.trigger_price)}).`).catch(() => undefined);
      continue;
    }

    const vault = d.vaultFor(o.user_id, o.wallet_id);
    if (!vault || !d.signer.fillOrder) continue;

    // On-chain order: the signer fills each coin through the pools; the contract
    // only lets it pay the wallet at the order's price or better.
    busyUsers.add(`${o.user_id}:${o.wallet_id ?? 0}`);
    let left = coinsOf(o);
    const results: TradeResult[] = [];
    let note: string | null = o.note;
    for (const c of coinsOf(o)) {
      const r = await d.signer.fillOrder(vault.json, c);
      if (r.ok) { results.push(r); left = left.filter(x => x !== c && !(x.txid === c.txid && x.vout === c.vout)); continue; }
      if (r.code === 'gone') { left = left.filter(x => !(x.txid === c.txid && x.vout === c.vout)); note = 'filled on-chain'; continue; }
      note = r.code === 'not_reached' ? 'triggered, waiting for the pools to reach the price'
        : RETRYABLE.has(r.code) ? r.code.replace(/_/g, ' ') : `fill failed: ${r.code}`;
      break;
    }
    if (left.length !== coinsOf(o).length) d.update(o.id, { onchain: JSON.stringify(left), note });
    else if (note !== o.note) d.update(o.id, { note });
    if (results.length) {
      filled++;
      prices.delete(o.category);
      const dec = await decOfOrder(d, o.category);
      const m = await d.money?.(o.user_id).catch(() => undefined);
      for (const r of results) if (r.ok) await (d.notifyHtml ?? d.notify)(o.chat_id, orderFilledText(o, r, tokenName(d, o.category), dec, m)).catch(() => undefined);
    }
    if (left.length === 0) {
      armed.delete(o.id);
      d.update(o.id, { status: 'filled', note: results.length ? null : note, txid: results.at(-1)?.ok ? (results.at(-1) as Extract<TradeResult, { ok: true }>).txid : null, onchain: '[]' });
    }
  }

  // Closing pass: cancelled / expired orders whose coins are still on-chain go back to the wallet.
  for (const o of d.closing?.() ?? []) {
    const vault = d.vaultFor(o.user_id, o.wallet_id);
    if (!vault || !d.signer?.cancelOrder) continue;
    let left = coinsOf(o);
    for (const c of coinsOf(o)) {
      const r = await d.signer.cancelOrder(vault.json, c);
      if (r.ok || r.code === 'gone') left = left.filter(x => !(x.txid === c.txid && x.vout === c.vout));
      else { if (o.note !== `returning funds: ${r.code}`) d.update(o.id, { note: `returning funds: ${r.code}`, onchain: JSON.stringify(left) }); break; }
    }
    if (left.length !== coinsOf(o).length) d.update(o.id, { onchain: JSON.stringify(left), note: left.length ? o.note : 'funds back in the wallet' });
  }
  return { checked: orders.length, filled };
}

export function startOrderWatcher(d: WatcherDeps, intervalMs = 20_000): () => void {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    runOrderTick(d)
      .then(r => { if (r.filled) console.log(`[orders] tick: ${r.checked} open, ${r.filled} filled`); })
      .catch(err => console.error('[orders] tick failed:', err))
      .finally(() => { running = false; });
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
