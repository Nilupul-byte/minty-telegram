import { describe, it, expect, vi } from 'vitest';
import { appendFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Ledger, type LedgerEvent } from '../../signer/ledger.js';
import { computeDashboard, computeStats, publicStats, shortWallet } from '../compute.js';
import { StatsService } from '../service.js';
import { renderStatsPage } from '../page.js';
import { inlineScriptHashes, pageSecurityHeaders } from '../headers.js';
import { createHash } from 'node:crypto';

const T0 = 1_800_000_000_000, DAY = 86_400_000, HOUR = 3_600_000;
const A = 'bchtest:pwalletA', B = 'bchtest:pwalletB', TOK = 'aa'.repeat(32), TOK2 = 'bb'.repeat(32);
const trade = (at: number, wallet: string, side: 'buy' | 'sell', category: string, tokens: bigint, sats: bigint, delta: bigint, fee = 0n): LedgerEvent =>
  ({ type: 'trade', at, wallet, side, category, tokens: String(tokens), sats: String(sats), platformFee: String(fee), protocolFee: '0', minerFee: '2000', vaultSatsDelta: String(delta), txids: ['t'], venues: ['Cauldron'] });
const wallet = (at: number, w: string): LedgerEvent => ({ type: 'wallet', at, wallet: w, stateCategory: 'cc'.repeat(32), txid: 'g', maxTradeLossSats: '1', maxLossPerWindowSats: '1' });

describe('ledger file', () => {
  it('appends and reads back; skips a torn last line; filters by time', () => {
    const f = path.join(mkdtempSync(path.join(tmpdir(), 'led-')), 'l.jsonl');
    const l = new Ledger(f);
    l.append(wallet(T0, A));
    l.append(trade(T0 + 1, A, 'buy', TOK, 1000n, 990_000n, -1_000_000n));
    appendFileSync(f, '{"type":"trade","at":');
    expect(l.read().length).toBe(2);
    expect(l.read(T0).length).toBe(1);
  });
});

describe('stats', () => {
  const events: LedgerEvent[] = [
    wallet(T0, A), wallet(T0, B),
    // A buys 1,000 tokens for 1,000,000 sats all-in, sells half for 600,000 net -> +100,000 realized
    trade(T0 + 1, A, 'buy', TOK, 1000n, 990_000n, -1_000_000n, 9_900n),
    trade(T0 + 2, A, 'sell', TOK, 500n, 610_000n, 600_000n, 6_100n),
    // B buys TOK2 and still holds
    trade(T0 + DAY + 5, B, 'buy', TOK2, 100n, 198_000n, -200_000n, 1_980n),
  ];

  it('counts wallets, trades, volume (all time and 24h), fees, top tokens', () => {
    const s = computeStats({ events, now: T0 + DAY + 10 });
    expect(s).toMatchObject({ walletsCreated: 2, walletsTraded: 2, trades: 3, trades24h: 1 });
    expect(s.volumeSats).toBe(990_000n + 610_000n + 198_000n);
    expect(s.volume24hSats).toBe(198_000n);
    expect(s.platformFeesSats).toBe(9_900n + 6_100n + 1_980n);
    expect(s.topTokens.map(t => t.category)).toEqual([TOK, TOK2]);
    expect(s.topTokens[0]).toMatchObject({ trades: 2, buys: 1, sells: 1 });
  });

  it('PnL: realized at average cost, open positions at the live price, all fees included', () => {
    const prices = new Map([[TOK, 1_200], [TOK2, 1_500]]); // sats per token
    const s = computeStats({ events, prices, now: T0 + DAY + 10 });
    const a = s.wallets.get(A)!, b = s.wallets.get(B)!;
    expect(a.realizedSats).toBe(100_000n);               // 600,000 - 500,000 basis
    expect(a.byToken.get(TOK)).toEqual({ realizedSats: 100_000n, valueSats: 600_000n });
    expect(a.unrealizedSats).toBe(500n * 1_200n - 500_000n); // +100,000 on the half still held
    expect(b.unrealizedSats).toBe(100n * 1_500n - 200_000n); // -50,000
    expect(s.pnl).toMatchObject({ realizedSats: 100_000n, unrealizedSats: 50_000n, totalSats: 150_000n, walletsInProfit: 1, walletsWithPnl: 2 });
  });

  it('tokens withdrawn (or swept without Minty) leave at cost: no fake loss', () => {
    const prices = new Map([[TOK, 1_000]]);
    const withdrawn: LedgerEvent = { type: 'withdraw', at: T0 + 3, wallet: A, sats: '800', category: TOK, tokens: '250', txid: 'w' };
    const s = computeStats({ events: [...events, withdrawn], prices, now: T0 + 10 });
    expect(s.wallets.get(A)!.positions.get(TOK)).toEqual({ tokens: 250n, cost: 250_000n });
    // Same thing seen only on-chain (keyless withdraw-all): holdings scale the position down.
    const s2 = computeStats({ events, prices, holdings: new Map([[A, new Map([[TOK, 0n]])]]), now: T0 + 10 });
    expect(s2.wallets.get(A)!.unrealizedSats).toBe(0n);
  });

  it('a sell of tokens bought before tracking started books no made-up profit', () => {
    const s = computeStats({ events: [trade(T0, A, 'sell', TOK, 100n, 50_000n, 48_000n)] });
    expect(s.wallets.get(A)!.realizedSats).toBe(0n);
  });

  it('the public view has activity only: no PnL, no full wallet addresses', () => {
    const pub = publicStats(computeStats({ events, now: T0 + DAY }), c => (c === TOK ? 'TEST' : 'OTHER'));
    const json = JSON.stringify(pub);
    expect(json).not.toContain('pwalletA');
    expect(json).not.toMatch(/pnl|realized/i);
    expect(pub.topTokens[0].name).toBe('TEST');
  });
});

describe('stats service + page', () => {
  it('caches for a minute and keeps the last good numbers if the signer is unreachable', async () => {
    let t = T0;
    const ledger = vi.fn(async () => [wallet(T0, A)] as LedgerEvent[] | null);
    const svc = new StatsService({ ledger, price: async () => null, holdings: async () => new Map(), now: () => t });
    expect((await svc.get())!.walletsCreated).toBe(1);
    await svc.get();
    expect(ledger).toHaveBeenCalledTimes(1);
    t += 61_000;
    ledger.mockResolvedValueOnce(null);
    expect((await svc.get())!.walletsCreated).toBe(1);
  });

  it('renders the page, escapes token names, and degrades when stats are down', () => {
    const ev = [trade(T0, A, 'buy', TOK, 10n, 100_000n, -102_000n)];
    const pub = publicStats(computeStats({ events: ev, now: T0 }), () => '<script>x</script>', computeDashboard(ev, T0));
    const html = renderStatsPage(pub, { network: 'chipnet', botUsername: 'testymiintybot', blockHeight: 123456 });
    expect(html).toContain('Minty\'s <em>ledger</em>');
    expect(html).toContain('0.001000 tBCH');
    expect(html).toContain('https://t.me/testymiintybot');
    expect(html).toContain('123,456');
    expect(html).not.toContain('<script>x');
    expect(renderStatsPage(null, { network: 'chipnet' })).toContain('Try again in a minute');
  });

  it('shows token icons only for categories that have one, and Minty\'s logo when present', () => {
    const ev = [trade(T0, A, 'buy', TOK, 10n, 100_000n, -102_000n), trade(T0, B, 'buy', TOK2, 10n, 100_000n, -102_000n)];
    const pub = publicStats(computeStats({ events: ev, now: T0 }), c => c.slice(0, 4), computeDashboard(ev, T0));
    const html = renderStatsPage(pub, { network: 'mainnet', icons: new Set([TOK]), logo: true });
    expect(html).toContain(`/stats/t/${TOK}.webp`);
    expect(html).not.toContain(`/stats/t/${TOK2}.webp`); // falls back to initials
    expect(html).toContain('src="/stats/minty.webp"');
    expect(renderStatsPage(pub, { network: 'mainnet' })).not.toContain('/stats/minty.webp');
  });

  it('serves the page with a strict CSP that allows exactly its own inline script', () => {
    const ev = [trade(T0, A, 'buy', TOK, 10n, 100_000n, -102_000n)];
    const pub = publicStats(computeStats({ events: ev, now: T0 }), c => c.slice(0, 4), computeDashboard(ev, T0));
    for (const html of [renderStatsPage(pub, { network: 'mainnet', logo: true }), renderStatsPage(null, { network: 'chipnet' })]) {
      const h = pageSecurityHeaders(html);
      const csp = h['Content-Security-Policy'];
      expect(csp).toContain("default-src 'none'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).not.toMatch(/script-src[^;]*unsafe-inline/);
      // Every inline script on the page is allowed by its hash, and nothing else.
      const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
      expect(inlineScriptHashes(html)).toHaveLength(scripts.length);
      for (const body of scripts) expect(csp).toContain(`'sha256-${createHash('sha256').update(body).digest('base64')}'`);
      expect(html).not.toMatch(/<script[^>]/); // no external or attributed scripts to allow
      expect(h['X-Content-Type-Options']).toBe('nosniff');
      expect(h['X-Frame-Options']).toBe('DENY');
      expect(h['Referrer-Policy']).toBe('no-referrer');
    }
  });
});

describe('open positions at liquidation value', () => {
  it('uses the real sell quote over spot (big position, small pool)', () => {
    const ev: LedgerEvent[] = [trade(T0, A, 'buy', TOK, 1000n, 990_000n, -1_000_000n)];
    const spot = computeStats({ events: ev, prices: new Map([[TOK, 1_000]]) });
    const real = computeStats({ events: ev, prices: new Map([[TOK, 1_000]]), liquidation: () => 870_000n });
    expect(spot.wallets.get(A)!.unrealizedSats).toBe(0n);
    expect(real.wallets.get(A)!.unrealizedSats).toBe(-130_000n);
  });
});

describe('dashboard', () => {
  const now = T0 + 10 * DAY;
  const ev: LedgerEvent[] = [
    wallet(now - 9 * DAY, A), wallet(now - 2 * HOUR, B),
    { ...trade(now - 8 * DAY, A, 'buy', TOK, 10n, 100_000n, -101_000n), venueSats: { Cauldron: '100000' } } as LedgerEvent,
    { ...trade(now - 3 * HOUR, A, 'buy', TOK, 10n, 300_000n, -303_000n, 3_000n), venueSats: { Cauldron: '200000', 'Guanaco 0.05%': '100000' } } as LedgerEvent,
    trade(now - 2 * HOUR, B, 'sell', TOK2, 5n, 50_000n, 49_000n, 500n),
  ];
  const d = computeDashboard(ev, now);

  it('periods: volume, buys/sells, distinct and returning wallets, new wallets', () => {
    expect(d.periods['24h']).toMatchObject({ volumeSats: 350_000n, trades: 2, buys: 1, sells: 1, wallets: 2, returningWallets: 0, newWallets: 1 });
    expect(d.periods.all).toMatchObject({ volumeSats: 450_000n, trades: 3, wallets: 2, returningWallets: 1, newWallets: 2 });
    expect(d.periods['7d'].volumeChangePct).toBe(250); // 350k vs 100k the week before
  });

  it('daily series, venue split, live feed (newest first, short wallets)', () => {
    expect(d.daily).toHaveLength(10); // days since the first event (min 7, max 30)
    expect(d.daily[d.daily.length - 1]).toMatchObject({ buySats: 300_000n, sellSats: 50_000n, trades: 2, newWallets: 1 });
    // The last trade has no per-venue split recorded: it counts under its listed venue.
    expect(d.venues.map(v => [v.venue, v.volumeSats])).toEqual([['Cauldron', 350_000n], ['Guanaco 0.05%', 100_000n]]);
    expect(d.recent[0].side).toBe('sell');
    expect(shortWallet('bchtest:pwpfpe90han5wcutrny3u77nn8taer8qn6y8mym5sq8kmgys7ku2gu85q2hpt')).toBe('pwpfp…2hpt');
  });

  it('revenue only appears when switched on', () => {
    const s = computeStats({ events: ev, now });
    expect(JSON.stringify(publicStats(s, c => c, d))).not.toContain('feesSats');
    expect(publicStats(s, c => c, d, { showRevenue: true }).revenue).toEqual({ feesSats: '3500' });
  });
});
