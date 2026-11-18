// Live stats: the signer's ledger + current prices + on-chain holdings,
// cached for a minute (the public page and the bot both read from here).
import { cashAddressToLockingBytecode } from '@bitauth/libauth';
import type { LedgerEvent } from '../signer/ledger.js';
import { computeDashboard, computeStats, type Dashboard, type Stats } from './compute.js';

export interface StatsDeps {
  ledger(): Promise<LedgerEvent[] | null>;
  price(category: string): Promise<{ price: number } | null>;
  /** What selling `tokens` of a category right now would return (sats, after impact and fees). */
  liquidationValue?(category: string, tokens: bigint): Promise<bigint | null>;
  /** Token holdings of a wallet address, by category. */
  holdings(walletAddress: string): Promise<Map<string, bigint>>;
  now?: () => number;
}

export class StatsService {
  private cache: { at: number; stats: Stats; dash: Dashboard } | null = null;
  private inflight: Promise<Stats | null> | null = null;
  constructor(private d: StatsDeps, private ttlMs = 60_000) {}

  /** Periods, daily series, venues, live feed (from the same cached load). */
  async dashboard(): Promise<Dashboard | null> {
    await this.get();
    return this.cache?.dash ?? null;
  }

  async get(): Promise<Stats | null> {
    const now = this.d.now?.() ?? Date.now();
    if (this.cache && now - this.cache.at < this.ttlMs) return this.cache.stats;
    this.inflight ??= this.load(now).finally(() => { this.inflight = null; });
    return this.inflight;
  }

  private async load(now: number): Promise<Stats | null> {
    const events = await this.d.ledger();
    if (!events) return this.cache?.stats ?? null; // signer unreachable: serve the last good numbers
    // First pass without market data, to see which wallets/tokens have open positions.
    const dry = computeStats({ events, now });
    const open = [...dry.wallets.values()].filter(w => [...w.positions.values()].some(p => p.tokens > 0n));
    const cats = new Set(open.flatMap(w => [...w.positions].filter(([, p]) => p.tokens > 0n).map(([c]) => c)));
    const prices = new Map<string, number>();
    await Promise.all([...cats].map(async c => { const p = await this.d.price(c).catch(() => null); if (p) prices.set(c, p.price); }));
    const holdings = new Map<string, Map<string, bigint>>();
    for (let i = 0; i < open.length; i += 8) {
      await Promise.all(open.slice(i, i + 8).map(async w => { holdings.set(w.wallet, await this.d.holdings(w.wallet).catch(() => new Map())); }));
    }
    // Liquidation value of every open position (after the on-chain holdings check).
    const sized = computeStats({ events, prices, holdings, now });
    const liq = new Map<string, bigint>();
    if (this.d.liquidationValue) {
      const jobs: Array<Promise<void>> = [];
      for (const w of sized.wallets.values()) for (const [cat, p] of w.positions) {
        if (p.tokens <= 0n) continue;
        jobs.push(this.d.liquidationValue(cat, p.tokens).then(v => { if (v !== null) liq.set(`${w.wallet}|${cat}|${p.tokens}`, v); }).catch(() => undefined));
      }
      await Promise.all(jobs);
    }
    const stats = computeStats({ events, prices, holdings, now, liquidation: (w, c, t) => liq.get(`${w}|${c}|${t}`) });
    this.cache = { at: now, stats, dash: computeDashboard(events, now) };
    return stats;
  }
}

/** Market-backed holdings reader. */
export function holdingsVia(coinsAt: (lock: Uint8Array) => Promise<Array<{ token?: { category: string; amount: bigint; nft?: unknown } }>>) {
  return async (address: string) => {
    const lb = cashAddressToLockingBytecode(address);
    if (typeof lb === 'string') return new Map<string, bigint>();
    const m = new Map<string, bigint>();
    for (const c of await coinsAt(lb.bytecode)) if (c.token && !c.token.nft) m.set(c.token.category, (m.get(c.token.category) ?? 0n) + c.token.amount);
    return m;
  };
}
