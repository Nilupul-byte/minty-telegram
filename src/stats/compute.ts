// Stats from the signer's ledger. Pure: no network, no DB.
//
// PnL is per wallet per token, average cost basis, everything in sats:
//   buy:  position += tokens, cost += BCH that left the wallet (incl. all fees)
//   sell: realized += BCH that came back (after all fees) - cost * sold / held
//   open: unrealized = what selling the held tokens right now would return
//         (a real routed quote: price impact and every fee included) - remaining cost.
//         Spot price x tokens overstates big positions in small pools, so it is
//         only the fallback when no liquidation value is given.
// Tokens that left the wallet without a sale (withdrawn) take their share of
// the cost with them and are not counted as profit or loss: pass the wallet's
// on-chain holdings and the open position is scaled down to what is still there.
import type { LedgerEvent } from '../signer/ledger.js';

export interface Position { tokens: bigint; cost: bigint }
export interface WalletPnl {
  wallet: string;
  trades: number;
  volumeSats: bigint;
  realizedSats: bigint;
  unrealizedSats: bigint;
  /** Open positions valued at what selling them now would return (sats). */
  openValueSats: bigint;
  positions: Map<string, Position>;
  /** Per token: realized PnL so far, and the open position's value now (null if it couldn't be priced). */
  byToken: Map<string, { realizedSats: bigint; valueSats: bigint | null }>;
}

export interface Stats {
  generatedAt: number;
  walletsCreated: number;
  walletsTraded: number;
  trades: number;
  trades24h: number;
  volumeSats: bigint;
  volume24hSats: bigint;
  platformFeesSats: bigint;
  topTokens: Array<{ category: string; volumeSats: bigint; trades: number; buys: number; sells: number; traders: number }>;
  pnl: { realizedSats: bigint; unrealizedSats: bigint; totalSats: bigint; walletsInProfit: number; walletsWithPnl: number };
  wallets: Map<string, WalletPnl>;
}

export interface StatsInputs {
  events: LedgerEvent[];
  /** Spot price (sats per token unit) for categories with open positions. */
  prices?: Map<string, number>;
  /** On-chain token holdings per wallet per category, if known. */
  holdings?: Map<string, Map<string, bigint>>;
  /** Liquidation value (sats, after impact and fees) of `tokens` of a category, if known. */
  liquidation?: (wallet: string, category: string, tokens: bigint) => bigint | undefined;
  now?: number;
}

const DAY = 86_400_000;

export function computeStats({ events, prices = new Map(), holdings, liquidation, now = Date.now() }: StatsInputs): Stats {
  const wallets = new Map<string, WalletPnl>();
  const tokens = new Map<string, { volumeSats: bigint; trades: number; buys: number; sells: number; wallets: Set<string> }>();
  let walletsCreated = 0, trades = 0, trades24h = 0;
  let volumeSats = 0n, volume24hSats = 0n, platformFeesSats = 0n;
  const w = (id: string) => {
    let x = wallets.get(id);
    if (!x) { x = { wallet: id, trades: 0, volumeSats: 0n, realizedSats: 0n, unrealizedSats: 0n, openValueSats: 0n, positions: new Map(), byToken: new Map() }; wallets.set(id, x); }
    return x;
  };

  for (const e of [...events].sort((a, b) => a.at - b.at)) {
    if (e.type === 'wallet') { walletsCreated++; continue; }
    if (e.type === 'order') continue; // bookkeeping; a fill also writes a 'trade' event
    if (e.type === 'withdraw') {
      // A token withdrawal removes tokens at cost (no PnL).
      if (e.category && e.tokens) {
        const p = w(e.wallet).positions.get(e.category);
        if (p && p.tokens > 0n) {
          const out = BigInt(e.tokens) > p.tokens ? p.tokens : BigInt(e.tokens);
          p.cost -= (p.cost * out) / p.tokens;
          p.tokens -= out;
        }
      }
      continue;
    }
    const sats = BigInt(e.sats), tok = BigInt(e.tokens), delta = BigInt(e.vaultSatsDelta);
    trades++; volumeSats += sats; platformFeesSats += BigInt(e.platformFee);
    if (now - e.at < DAY) { trades24h++; volume24hSats += sats; }
    const t = tokens.get(e.category) ?? { volumeSats: 0n, trades: 0, buys: 0, sells: 0, wallets: new Set<string>() };
    t.volumeSats += sats; t.trades++; t.wallets.add(e.wallet); if (e.side === 'buy') t.buys++; else t.sells++;
    tokens.set(e.category, t);

    const x = w(e.wallet);
    x.trades++; x.volumeSats += sats;
    const p = x.positions.get(e.category) ?? { tokens: 0n, cost: 0n };
    if (e.side === 'buy') {
      p.tokens += tok;
      p.cost += -delta; // everything the buy cost the wallet
    } else if (p.tokens > 0n) {
      const sold = tok > p.tokens ? p.tokens : tok;
      const basis = (p.cost * sold) / p.tokens;
      // Proceeds for the part we have a cost for (tokens bought before tracking started have no basis).
      const r = (delta * sold) / tok - basis;
      x.realizedSats += r;
      const bt = x.byToken.get(e.category) ?? { realizedSats: 0n, valueSats: null };
      bt.realizedSats += r;
      x.byToken.set(e.category, bt);
      p.cost -= basis;
      p.tokens -= sold;
    }
    x.positions.set(e.category, p);
  }

  let realized = 0n, unrealized = 0n, inProfit = 0, withPnl = 0;
  for (const x of wallets.values()) {
    for (const [cat, p] of x.positions) {
      if (p.tokens <= 0n) continue;
      const onChain = holdings?.get(x.wallet)?.get(cat);
      if (onChain !== undefined && onChain < p.tokens) { p.cost = (p.cost * onChain) / p.tokens; p.tokens = onChain; }
      if (p.tokens === 0n) continue;
      const price = prices.get(cat);
      const value = liquidation?.(x.wallet, cat, p.tokens) ?? (price === undefined ? undefined : BigInt(Math.floor(Number(p.tokens) * price)));
      if (value === undefined) continue;
      const bt = x.byToken.get(cat) ?? { realizedSats: 0n, valueSats: null };
      bt.valueSats = value;
      x.byToken.set(cat, bt);
      x.openValueSats += value;
      x.unrealizedSats += value - p.cost;
    }
    realized += x.realizedSats; unrealized += x.unrealizedSats;
    if (x.trades > 0) { withPnl++; if (x.realizedSats + x.unrealizedSats > 0n) inProfit++; }
  }

  return {
    generatedAt: now, walletsCreated, walletsTraded: [...wallets.values()].filter(x => x.trades > 0).length,
    trades, trades24h, volumeSats, volume24hSats, platformFeesSats,
    topTokens: [...tokens].map(([category, t]) => ({ category, volumeSats: t.volumeSats, trades: t.trades, buys: t.buys, sells: t.sells, traders: t.wallets.size })).sort((a, b) => (b.volumeSats > a.volumeSats ? 1 : b.volumeSats < a.volumeSats ? -1 : 0)),
    pnl: { realizedSats: realized, unrealizedSats: unrealized, totalSats: realized + unrealized, walletsInProfit: inProfit, walletsWithPnl: withPnl },
    wallets,
  };
}

// ---- Dashboard: periods, daily series, venues, live feed ----

export type Period = '24h' | '7d' | '30d' | 'all';
export const PERIODS: Record<Period, number> = { '24h': DAY, '7d': 7 * DAY, '30d': 30 * DAY, all: Number.POSITIVE_INFINITY };

export interface PeriodStats {
  volumeSats: bigint; buyVolumeSats: bigint; sellVolumeSats: bigint;
  trades: number; buys: number; sells: number;
  /** Distinct wallets that traded; and of those, how many traded on 2+ different days. */
  wallets: number; returningWallets: number;
  newWallets: number;
  feesSats: bigint;
  /** % change vs the previous period of the same length (null for "all" or no previous data). */
  volumeChangePct: number | null; tradesChangePct: number | null;
}

export interface Dashboard {
  periods: Record<Period, PeriodStats>;
  daily: Array<{ day: string; buySats: bigint; sellSats: bigint; trades: number; newWallets: number; feesSats: bigint }>;
  venues: Array<{ venue: string; volumeSats: bigint; trades: number }>;
  recent: Array<{ at: number; side: 'buy' | 'sell'; category: string; sats: bigint; wallet: string; txid: string }>;
  since: number | null;
}

const dayOf = (t: number) => new Date(t).toISOString().slice(0, 10);

export function computeDashboard(events: LedgerEvent[], now = Date.now(), maxDays = 30): Dashboard {
  // Chart covers the days since the first recorded event (at least a week, at most maxDays).
  const first = events.length ? Math.min(...events.map(e => e.at)) : now;
  const days = Math.min(maxDays, Math.max(7, Math.floor((now - first) / DAY) + 1));
  const trades = events.filter((e): e is Extract<LedgerEvent, { type: 'trade' }> => e.type === 'trade');
  const walletsMade = events.filter(e => e.type === 'wallet');
  const window = (from: number, to: number): PeriodStats => {
    const ts = trades.filter(e => e.at > from && e.at <= to);
    const days = new Map<string, Set<string>>();
    for (const e of ts) { const d = days.get(e.wallet) ?? new Set(); d.add(dayOf(e.at)); days.set(e.wallet, d); }
    const sum = (f: (e: typeof ts[number]) => bigint) => ts.reduce((t, e) => t + f(e), 0n);
    return {
      volumeSats: sum(e => BigInt(e.sats)),
      buyVolumeSats: sum(e => (e.side === 'buy' ? BigInt(e.sats) : 0n)),
      sellVolumeSats: sum(e => (e.side === 'sell' ? BigInt(e.sats) : 0n)),
      trades: ts.length, buys: ts.filter(e => e.side === 'buy').length, sells: ts.filter(e => e.side === 'sell').length,
      wallets: days.size, returningWallets: [...days.values()].filter(d => d.size > 1).length,
      newWallets: walletsMade.filter(e => e.at > from && e.at <= to).length,
      feesSats: sum(e => BigInt(e.platformFee)),
      volumeChangePct: null, tradesChangePct: null,
    };
  };
  const pct = (a: number, b: number) => (b > 0 ? Math.round(((a - b) / b) * 1000) / 10 : null);
  const periods = {} as Record<Period, PeriodStats>;
  for (const [k, len] of Object.entries(PERIODS) as Array<[Period, number]>) {
    const cur = window(Number.isFinite(len) ? now - len : -1, now);
    if (Number.isFinite(len)) {
      const prev = window(now - 2 * len, now - len);
      cur.volumeChangePct = pct(Number(cur.volumeSats), Number(prev.volumeSats));
      cur.tradesChangePct = pct(cur.trades, prev.trades);
    }
    periods[k] = cur;
  }
  const daily: Dashboard['daily'] = [];
  for (let i = days - 1; i >= 0; i--) {
    const day = dayOf(now - i * DAY);
    const ts = trades.filter(e => dayOf(e.at) === day);
    daily.push({
      day,
      buySats: ts.reduce((t, e) => t + (e.side === 'buy' ? BigInt(e.sats) : 0n), 0n),
      sellSats: ts.reduce((t, e) => t + (e.side === 'sell' ? BigInt(e.sats) : 0n), 0n),
      trades: ts.length,
      newWallets: walletsMade.filter(e => dayOf(e.at) === day).length,
      feesSats: ts.reduce((t, e) => t + BigInt(e.platformFee), 0n),
    });
  }
  const venues = new Map<string, { volumeSats: bigint; trades: number }>();
  for (const e of trades) {
    const split = e.venueSats ?? Object.fromEntries(e.venues.map(v => [v, (BigInt(e.sats) / BigInt(Math.max(1, e.venues.length))).toString()]));
    for (const [v, x] of Object.entries(split)) {
      const cur = venues.get(v) ?? { volumeSats: 0n, trades: 0 };
      cur.volumeSats += BigInt(x); cur.trades++;
      venues.set(v, cur);
    }
  }
  return {
    periods, daily,
    venues: [...venues].map(([venue, v]) => ({ venue, ...v })).sort((a, b) => (b.volumeSats > a.volumeSats ? 1 : -1)),
    recent: [...trades].sort((a, b) => b.at - a.at).slice(0, 16).map(e => ({ at: e.at, side: e.side, category: e.category, sats: BigInt(e.sats), wallet: e.wallet, txid: e.txids[e.txids.length - 1] ?? '' })),
    since: events.length ? Math.min(...events.map(e => e.at)) : null,
  };
}

/** "bchtest:pwpf…85q2" style short form (the address is public on-chain anyway). */
export function shortWallet(addr: string): string {
  const body = addr.includes(':') ? addr.split(':')[1] : addr;
  return `${body.slice(0, 5)}…${body.slice(-4)}`;
}

/** JSON-safe public view: activity aggregates only. PnL stays private (the bot shows it to each wallet's owner). */
export function publicStats(s: Stats, nameOf: (category: string) => string, dash?: Dashboard, opts: { showRevenue?: boolean } = {}) {
  const b = (x: bigint) => x.toString();
  const per = (p: PeriodStats) => ({
    volumeSats: b(p.volumeSats), buyVolumeSats: b(p.buyVolumeSats), sellVolumeSats: b(p.sellVolumeSats),
    trades: p.trades, buys: p.buys, sells: p.sells, wallets: p.wallets, returningWallets: p.returningWallets, newWallets: p.newWallets,
    avgTradeSats: p.trades ? b(p.volumeSats / BigInt(p.trades)) : '0',
    volumeChangePct: p.volumeChangePct, tradesChangePct: p.tradesChangePct,
    ...(opts.showRevenue ? { feesSats: b(p.feesSats) } : {}),
  });
  return {
    generatedAt: new Date(s.generatedAt).toISOString(),
    since: dash?.since ? new Date(dash.since).toISOString() : null,
    walletsCreated: s.walletsCreated, walletsTraded: s.walletsTraded,
    trades: s.trades, trades24h: s.trades24h,
    volumeSats: b(s.volumeSats), volume24hSats: b(s.volume24hSats),
    topTokens: s.topTokens.slice(0, 10).map(t => ({ name: nameOf(t.category), category: t.category, volumeSats: b(t.volumeSats), trades: t.trades, buys: t.buys, sells: t.sells, traders: t.traders })),
    ...(dash ? {
      periods: Object.fromEntries(Object.entries(dash.periods).map(([k, p]) => [k, per(p)])) as Record<Period, ReturnType<typeof per>>,
      daily: dash.daily.map(d => ({ day: d.day, buySats: b(d.buySats), sellSats: b(d.sellSats), trades: d.trades, newWallets: d.newWallets, ...(opts.showRevenue ? { feesSats: b(d.feesSats) } : {}) })),
      venues: dash.venues.map(v => ({ venue: v.venue, volumeSats: b(v.volumeSats), trades: v.trades })),
      recent: dash.recent.map(r => ({ at: new Date(r.at).toISOString(), side: r.side, token: nameOf(r.category), category: r.category, sats: b(r.sats), wallet: shortWallet(r.wallet), txid: r.txid })),
    } : {}),
    ...(opts.showRevenue ? { revenue: { feesSats: b(s.platformFeesSats) } } : {}),
  };
}
