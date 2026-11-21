import { describe, it, expect } from 'vitest';
import { orderPriceSane, splitMinOut, validOrderCoin } from '../orders.js';

const CAT = 'a1'.repeat(32);
const coin = { side: 'buy', category: CAT, minOut: '1000', minCoinSats: '3000', maxFee: '1000', refundDelay: '144', txid: 'b2'.repeat(32), vout: 2, satoshis: '100000' };

describe('signer order checks', () => {
  it('refuses a giveaway price (below half of market), allows normal limits', () => {
    expect(orderPriceSane(1_200n, 1_000n)).toBe(true); // asks more than market: a normal limit
    expect(orderPriceSane(500n, 1_000n)).toBe(true); // half of market: still allowed (typo-tolerant)
    expect(orderPriceSane(499n, 1_000n)).toBe(false);
    expect(orderPriceSane(0n, 1_000n)).toBe(false);
    expect(orderPriceSane(10n, 0n)).toBe(true); // no market to compare: the contract still enforces minOut
  });
  it('splits a minimum across coins, never asking less in total', () => {
    const parts = splitMinOut(1_001n, [3n, 3n, 4n]);
    expect(parts.reduce((t, x) => t + x, 0n)).toBeGreaterThanOrEqual(1_001n);
    expect(parts).toEqual([301n, 301n, 401n]);
  });
  it('validates order coins from the bot', () => {
    expect(validOrderCoin(coin)).toBe(true);
    for (const bad of [{ ...coin, side: 'x' }, { ...coin, category: 'zz' }, { ...coin, minOut: '0' }, { ...coin, minOut: '-1' }, { ...coin, maxFee: '999999' }, { ...coin, txid: 'nope' }, { ...coin, vout: -1 }, { ...coin, refundDelay: '0' }, null]) {
      expect(validOrderCoin(bad)).toBe(false);
    }
  });
});
