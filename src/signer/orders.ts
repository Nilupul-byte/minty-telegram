// On-chain limit orders (MintyOrder, minty-vault/src/order.ts): request
// types and the signer's pure checks. Execution lives in server.ts next to
// trades (same chain reads, breaker, ledger and per-request serialization).
import type { WalletJson } from '../vault/wallet-record.js';

/** Place: buy = BCH to commit (sats, fee included); sell = basis points of the holding (every coin, largest first). */
export interface OrderPlaceRequest {
  vault: WalletJson;
  side: 'buy' | 'sell';
  category: string;
  amount: string;
  /** Least the wallet must get for the WHOLE order: tokens (buy) or sats (sell). Split across coins for sells. */
  minOut: string;
}

/** One order coin, as returned by place and passed back for fill / cancel. */
export interface OrderCoin {
  side: 'buy' | 'sell';
  category: string;
  minOut: string;
  minCoinSats: string;
  maxFee: string;
  /** Blocks before the keyless refund opens (part of the order's address). */
  refundDelay: string;
  txid: string;
  vout: number;
  /** BCH on the coin (buy: what the fill can spend). */
  satoshis: string;
  /** Tokens on the coin (sell). */
  tokens?: string;
}

export interface OrderRefRequest { vault: WalletJson; order: OrderCoin }

export type OrderPlaceResult =
  | { ok: true; orders: OrderCoin[]; platformFee: string; minerFee: string; budgetSpent: string; budgetTrades: string }
  | { ok: false; code: string; message: string };

export type OrderCloseResult = { ok: true; txid: string } | { ok: false; code: string; message: string };

/**
 * Defense in depth against a compromised bot: refuse an order whose price is
 * a giveaway next to the market (it would fill at once, far below fair value).
 * `marketOut` = what the same size gets at market right now. A limit order
 * normally asks MORE than market (it waits for a better price); we allow down
 * to half of market, so a mistyped but plausible price still goes through.
 */
export function orderPriceSane(minOut: bigint, marketOut: bigint): boolean {
  if (minOut <= 0n) return false;
  if (marketOut <= 0n) return true; // no market to compare with (the fill still enforces minOut)
  return minOut * 2n >= marketOut;
}

/** Splits a whole-order minimum across coins in proportion to their sizes (rounded up: never asks less in total). */
export function splitMinOut(minOut: bigint, sizes: bigint[]): bigint[] {
  const total = sizes.reduce((t, x) => t + x, 0n);
  if (total <= 0n) throw new Error('nothing to split');
  return sizes.map(s => (minOut * s + total - 1n) / total);
}

export function validOrderCoin(o: unknown): o is OrderCoin {
  const x = o as OrderCoin;
  const int = (v: unknown) => typeof v === 'string' && /^\d{1,20}$/.test(v);
  return !!x && (x.side === 'buy' || x.side === 'sell') && typeof x.category === 'string' && /^[0-9a-f]{64}$/.test(x.category)
    && int(x.minOut) && BigInt(x.minOut) > 0n && int(x.minCoinSats) && int(x.maxFee) && BigInt(x.maxFee) <= 10_000n
    && int(x.refundDelay) && BigInt(x.refundDelay) >= 1n && BigInt(x.refundDelay) <= 65_535n
    && typeof x.txid === 'string' && /^[0-9a-f]{64}$/.test(x.txid) && Number.isInteger(x.vout) && x.vout >= 0 && x.vout < 1000;
}
