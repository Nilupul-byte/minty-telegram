// Display currency: rate parsing, fallback + caching, formatting. No network (fake fetch).
import { describe, it, expect } from 'vitest';
import { RateFeed, fmtFiat, makeMoney, parseBitpay, parseCoingecko, isCurrency } from '../fiat.js';

const bitpay = { data: [{ code: 'BCH', rate: 1 }, { code: 'USD', rate: 204.24 }, { code: 'EUR', rate: 185.97 }, { code: 'ARS', rate: 319323.94 }, { code: 'VES', rate: 187209.5 }, { code: 'XXX', rate: 5 }, { code: 'GBP', rate: -1 }] };
const gecko = { 'bitcoin-cash': { usd: 206.77, eur: 188.34, ars: 323542, brl: 1220.71, php: 13204.96, gbp: 157.82, jpy: 33038, aud: 309.94 } };
const res = (j: unknown, ok = true) => ({ ok, json: async () => j });

describe('fiat rates', () => {
  it('parses BitPay and CoinGecko, ignoring unknown, BCH and bad rates', () => {
    expect(parseBitpay(bitpay)).toEqual({ USD: 204.24, EUR: 185.97, ARS: 319323.94, VES: 187209.5 });
    expect(parseCoingecko(gecko)).toMatchObject({ USD: 206.77, BRL: 1220.71, JPY: 33038 });
    expect(parseBitpay(null)).toEqual({});
    expect(isCurrency('ARS')).toBe(true);
    expect(isCurrency('XYZ')).toBe(false);
  });

  it('prefers BitPay, fills gaps from CoinGecko, caches, and survives an outage for an hour', async () => {
    let t = 0;
    const calls: string[] = [];
    let down = false;
    const feed = new RateFeed(async url => {
      calls.push(new URL(url).host);
      if (down) throw new Error('offline');
      return url.includes('bitpay') ? res(bitpay) : res(gecko);
    }, () => t);
    expect(await feed.rate('USD')).toBe(204.24);   // first fetch is awaited; BitPay wins
    expect(await feed.rate('BRL')).toBe(1220.71);  // only CoinGecko had it
    expect(await feed.rate('VES')).toBe(187209.5); // only BitPay has it
    expect(await feed.rate('BCH')).toBeNull();
    expect(calls).toEqual(['bitpay.com', 'api.coingecko.com']); // one refresh, cached
    down = true;
    t += 10 * 60_000; // stale + sources down: the last good rate is served at once
    expect(await feed.rate('USD')).toBe(204.24);
    await new Promise(r => setTimeout(r, 0)); // let the background refresh fail
    const n = calls.length;
    t += 30_000; // a failed refresh is not retried on every render
    expect(await feed.rate('USD')).toBe(204.24);
    expect(calls.length).toBe(n);
    t += 60 * 60_000; // older than an hour: no rate rather than a wrong one
    expect(await feed.rate('USD')).toBeNull();
  });

  it('a hanging source never blocks a screen once a rate is known', async () => {
    let t = 0;
    let hang = false;
    const feed = new RateFeed(async url => (hang ? new Promise(() => {}) : url.includes('bitpay') ? res(bitpay) : res(gecko)), () => t);
    expect(await feed.rate('USD')).toBe(204.24);
    hang = true;
    t += 10 * 60_000;
    const started = Date.now();
    expect(await feed.rate('USD')).toBe(204.24);
    expect(Date.now() - started).toBeLessThan(100);
  });
});

describe('formatting', () => {
  it('formats big and tiny amounts per currency', () => {
    // Prices: 4 significant digits (token prices are tiny).
    expect(fmtFiat(0.000246123, 'USD', 'price')).toBe('$0.0002461');
    // 4+ zeros after the point: a subscript count, never "e-7".
    expect(fmtFiat(0.0000246123, 'USD', 'price')).toBe('$0.0₄2461');
    expect(fmtFiat(1.234e-7, 'USD', 'price')).toBe('$0.0₆1234');
    expect(fmtFiat(1.23456, 'EUR', 'price')).toBe('€1.235');
    expect(fmtFiat(3_941.2, 'ARS', 'price')).toBe('AR$3,941.20');
    // Amounts: 2 decimals (JPY 0), "<$0.01" below a cent.
    expect(fmtFiat(1234.5, 'USD')).toBe('$1,234.50');
    expect(fmtFiat(0.2, 'USD')).toBe('$0.20');
    expect(fmtFiat(0.004, 'USD')).toBe('<$0.01');
    expect(fmtFiat(33038.4, 'JPY')).toBe('¥33,038');
    expect(fmtFiat(-2.5, 'EUR')).toBe('−€2.50');
    expect(fmtFiat(12, 'VES')).toBe('Bs. 12.00');
    expect(fmtFiat(0, 'PHP')).toBe('₱0');
  });

  it('Money: fiat with sats kept, a footer note only when fiat was shown, BCH mode unchanged', () => {
    const usd = makeMoney('USD', 200, { testnet: true });
    expect(usd.note()).toBe('');
    expect(usd.px(11.9148)).toBe('$0.0₄2383 (11.9148 sats)');
    expect(usd.pxShort(11.9148)).toBe('$0.0₄2383');
    expect(usd.approx(100_000n)).toBe(' (≈ $0.20)');
    // Below a cent: HTML-escaped, or Telegram rejects the message (MINTY panel bug, 2026-11-26).
    expect(usd.approx(1n)).toBe(' (≈ &lt;$0.01)');
    expect(usd.note()).toContain('USD at the mainnet BCH rate (1 BCH = $200.00). Test coins have no real value.');
    const bch = makeMoney('BCH', null, { testnet: true });
    expect([bch.px(11.9148), bch.approx(1n), bch.note()]).toEqual(['11.9148 sats', '', '']);
    const main = makeMoney('USD', 200, { testnet: false });
    main.px(1);
    expect(main.note()).not.toContain('mainnet');
  });
});
