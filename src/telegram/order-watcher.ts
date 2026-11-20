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
import {
  explainFailure, orderLine, orderMinOut, tokenCoins, tradeDoneText, triggered, type TradeDeps, type UserVault,
} from './trade-commands.js';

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
  update(id: number, patch: { status?: TelegramOrderRow['status']; note?: string | null; txid?: string | null }): void;
  /** The order's wallet (orders made before multi-wallet have none: use the active one). */
  vaultFor(userId: number, walletId?: number | null): UserVault | null;
  notify(chatId: number, text: string): Promise<void>;
  now?: () => number;
  /** Consecutive triggered ticks before a trading order fires (default 2; 1 = immediately). */
  confirmTicks?: number;
}

export async function runOrderTick(d: WatcherDeps): Promise<{ checked: number; filled: number }> {
  const now = d.now?.() ?? Date.now();
  const orders = d.open();
  const prices = new Map<string, Awaited<ReturnType<TradeDeps['price']>>>();
  // One fill per wallet per tick: a fill changes the wallet's coins.
  const busyUsers = new Set<string>();
  let filled = 0;

  for (const o of orders) {
    if (Date.parse(o.expires_at) <= now) {
      d.update(o.id, { status: 'expired', note: null });
      await d.notify(o.chat_id, `Order expired: ${orderLine(d.tokens, o, undefined, await decOfOrder(d, o.category))}`).catch(() => undefined);
      continue;
    }
    if (busyUsers.has(`${o.user_id}:${o.wallet_id ?? 0}`) || !d.signer) continue;

    if (!prices.has(o.category)) prices.set(o.category, await d.price(o.category).catch(() => null));
    const p = prices.get(o.category);
    if (!p || !triggered(o, p.price)) { armed.delete(o.id); continue; }
    // Anti stop-hunt: a trading order fires only if its trigger also held on
    // the previous tick (~20 s apart), so a one-block price spike can't trip it.
    // Once confirmed it stays armed while the trigger holds (a later "impact
    // too high, waiting" skip must not restart the confirmation).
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
      await d.notify(o.chat_id, `🔔 Alert #${o.num} hit: ${d.tokens.list.find(t => t.category === o.category)?.name ?? o.category.slice(0, 8)} is now ${p.price.toPrecision(5)} sats/token (target ${o.direction === 'below' ? '<=' : '>='} ${o.trigger_price.toPrecision(5)}).`).catch(() => undefined);
      continue;
    }

    const vault = d.vaultFor(o.user_id, o.wallet_id);
    if (!vault) {
      d.update(o.id, { status: 'failed', note: 'no vault' });
      continue;
    }

    // A % sell is sized on ALL coins of the token (what the signer sells).
    const held = o.side === 'sell' ? tokenCoins(await d.vaultCoins(vault), o.category) : [];
    const plan = orderMinOut(o, p.pools ?? p.pool, d.quote, held, vault.params.maxSellBps);
    if ('skip' in plan) {
      if (plan.skip === 'no tokens to sell') {
        d.update(o.id, { status: 'failed', note: plan.skip });
        await d.notify(o.chat_id, `Order #${o.num} (${o.kind} ${tokenName(d, o.category)}) triggered but your vault holds none of that token, so it was closed.`).catch(() => undefined);
      } else if (o.note !== plan.skip) d.update(o.id, { note: plan.skip });
      continue;
    }

    busyUsers.add(`${o.user_id}:${o.wallet_id ?? 0}`);
    const r: TradeResult = await d.signer.trade({ vault: vault.json, ...plan.req });
    if (r.ok) {
      armed.delete(o.id);
      filled++;
      d.update(o.id, { status: 'filled', note: null, txid: r.txid });
      await d.notify(o.chat_id, `Order #${o.num} filled (${o.kind} ${tokenName(d, o.category)}). ${tradeDoneText(d.tokens, r, await decOfOrder(d, o.category))}`).catch(() => undefined);
      // Prices moved: re-read next time this token comes up.
      prices.delete(o.category);
    } else if (RETRYABLE.has(r.code)) {
      const note = r.code === 'slippage' ? 'triggered, price slipped, retrying'
        : r.code === 'budget' ? 'triggered, daily budget used up, waiting for it to reset'
        : r.code.replace(/_/g, ' ');
      if (o.note !== note) d.update(o.id, { note });
    } else {
      armed.delete(o.id);
      d.update(o.id, { status: 'failed', note: r.code });
      await d.notify(o.chat_id, `Order #${o.num} (${o.kind} ${tokenName(d, o.category)}) could not run: ${explainFailure(r)}`).catch(() => undefined);
    }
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
