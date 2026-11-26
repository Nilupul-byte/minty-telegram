// Market reads for vault trading: pools (Cauldron + Guanaco), prices, routed
// quotes, vault coins with confirmation counts. No keys here; shared by Minty
// (quotes, limit-order watcher) and the signer (which re-reads everything
// itself and never trusts what Minty sends it).
//
// Pool discovery points at pool SCRIPTS; the pool coins are always read from
// Electrum at those scripts' addresses, so discovery can hide a pool but never
// invent one (and every trade is VM-checked before it is sent):
//   chipnet: Cauldron's indexer + VAULT_EXTRA_POOLS
//            ("<category>:<ownerPkh>" = Cauldron V2,
//             "<category>:<ownerPkh>:g<level>" = Guanaco, current script, fee level 0..6).
//   mainnet: also every pool coin found on-chain (vendor/discovery.ts).
// Orders are routed across all of them (vendor/router.ts): best single pool,
// or a split when that pays for the extra transaction.
import type { ElectrumNetworkProvider, Utxo } from 'cashscript';
import { SteadyElectrumProvider } from './electrum.js';
import { binToHex, hexToBin, sha256 } from '@bitauth/libauth';
import { guanacoRedeemScript, poolLabel, poolLock, poolModel, poolRedeemScript, spotPrice, type Pool, type PoolKind } from './vendor/pools.js';
import { bestRoute, type Route } from './vendor/router.js';
import { CAULDRON_INDEXER, cauldronPoolScripts, discoverPoolScripts, type PoolScriptRef } from './vendor/discovery.js';
import type { Network } from '../network.js';
/**
 * Minty's platform fee in basis points (100 = 1%) of the BCH side of every
 * trade: buys pay it out of the amount typed, sells out of the proceeds.
 * The signer charges it (PLATFORM_FEE_BPS in .env.signer); the bot reads the
 * same variable so its quotes match.
 */
export function platformFeeBps(env: NodeJS.ProcessEnv = process.env): bigint {
  const v = env.PLATFORM_FEE_BPS ?? '100';
  if (!/^\d{1,4}$/.test(v) || BigInt(v) > 500n) throw new Error('PLATFORM_FEE_BPS must be 0..500');
  return BigInt(v);
}
/** BCH that reaches the pools when the user spends `amount` and the fee comes out of it. */
export function afterFee(amount: bigint, bps: bigint): bigint {
  return (amount * 10_000n) / (10_000n + bps);
}

/** Extra miner fee of one more pool in a (single, atomic) trade transaction. */
export const LEG_COST = 300n;
/** Estimated miner fee of one sell transaction (~1.6 kB at 1 sat/byte, plus LEG_COST per extra pool); quotes and the signer's plan use the same number. */
export const SELL_FEE_EST = 1_600n;
/** Generous miner-fee reserve for a vault + pool trade (~1.2 kB at 1 sat/byte). */
export const TRADE_FEE_RESERVE = 2_000n;

export interface ChainCoin extends Utxo {
  /** Confirmations (0 = mempool). */
  confirmations: number;
}

type Rpc = { performRequest(m: string, ...a: unknown[]): Promise<unknown> };

function scripthash(lock: Uint8Array): string {
  return binToHex(sha256.hash(lock).reverse());
}

export interface ExtraPool { category: string; ownerPkh: string; guanacoLevel?: number }

export function parseExtraPools(spec: string | undefined): ExtraPool[] {
  return (spec ?? '').split(',').map(s => s.trim()).filter(Boolean).map(s => {
    const [category, ownerPkh, kind] = s.split(':').map(x => x.trim().toLowerCase());
    if (!/^[0-9a-f]{64}$/.test(category ?? '') || !/^[0-9a-f]{40}$/.test(ownerPkh ?? '')) throw new Error(`bad VAULT_EXTRA_POOLS entry: ${s}`);
    if (kind === undefined) return { category, ownerPkh };
    const m = /^g([0-6])$/.exec(kind);
    if (!m) throw new Error(`bad VAULT_EXTRA_POOLS kind "${kind}" (use g0..g6 for a Guanaco pool): ${s}`);
    return { category, ownerPkh, guanacoLevel: Number(m[1]) };
  });
}

function extraScript(e: ExtraPool): PoolScriptRef {
  const owner = hexToBin(e.ownerPkh);
  const redeemScript = e.guanacoLevel === undefined ? poolRedeemScript(owner) : guanacoRedeemScript(owner, e.guanacoLevel);
  return { ownerPkh: owner, redeemScript, lockingBytecode: poolLock({ ownerPkh: owner, redeemScript, utxo: undefined as never }) };
}

/**
 * Median time past of the last 11 blocks. Trades use MTP - 1 as their
 * locktime, and the wallet's budget window runs on that clock, which lags wall
 * time by about half of 11 blocks: ~5-20 min on chipnet (1-min blocks),
 * ~1 h on mainnet (10-min blocks), more after slow blocks.
 */
export async function medianTimePastOf(provider: ElectrumNetworkProvider): Promise<number> {
  const rpc = provider as unknown as Rpc;
  const tip = await provider.getBlockHeight();
  // All 11 headers at once: one round trip instead of 11 (~2 s saved per trade from Amsterdam).
  const heights = Array.from({ length: 11 }, (_, i) => tip - 10 + i);
  const headers = await Promise.all(heights.map(h => rpc.performRequest('blockchain.block.header', h) as Promise<string>));
  const times = headers.map(hex => Buffer.from(hex.slice(136, 144), 'hex').readUInt32LE(0));
  times.sort((a, b) => a - b);
  return times[5];
}

export class Market {
  readonly provider: ElectrumNetworkProvider;
  private extra: ExtraPool[];
  private network: Network;
  /** How long a pool read may be reused (ms). 0 = always read fresh (the signer). */
  private poolCacheMs: number;

  constructor(opts: { network: Network; electrumHost?: string; extraPools?: string; provider?: ElectrumNetworkProvider; poolCacheMs?: number }) {
    this.network = opts.network;
    this.poolCacheMs = opts.poolCacheMs ?? 0;
    this.provider = opts.provider ?? new SteadyElectrumProvider(opts.network, opts.electrumHost);
    this.extra = parseExtraPools(opts.extraPools);
  }

  private rpc(): Rpc { return this.provider as unknown as Rpc; }

  // 0-conf overlay: outputs we just spent / created, so a trade fired right
  // after another doesn't read a stale coin from Electrum (whose mempool view
  // can lag by a moment) and get rejected as a double spend. Entries expire.
  private spent = new Map<string, number>();
  private created = new Map<string, { lock: string; coin: ChainCoin; at: number }>();
  private static OVERLAY_MS = 10 * 60_000;
  private static SETTLE_MS = 20_000;

  /** Record a transaction we broadcast: inputs it spent, outputs it created (with their locking bytecode). */
  noteBroadcast(txid: string, spentOutpoints: Array<{ txid: string; vout: number }>, outputs: Array<{ vout: number; lock: Uint8Array; satoshis: bigint; token?: Utxo['token'] }>) {
    const now = Date.now();
    for (const o of spentOutpoints) this.spent.set(`${o.txid}:${o.vout}`, now);
    for (const o of outputs) {
      this.created.set(`${txid}:${o.vout}`, { lock: binToHex(o.lock), at: now, coin: { txid, vout: o.vout, satoshis: o.satoshis, confirmations: 0, ...(o.token ? { token: o.token } : {}) } });
    }
  }

  private prune() {
    const cutoff = Date.now() - Market.OVERLAY_MS;
    for (const [k, t] of this.spent) if (t < cutoff) this.spent.delete(k);
    for (const [k, v] of this.created) if (v.at < cutoff) this.created.delete(k);
  }

  /** UTXOs at a locking bytecode, with token data and confirmations (0-conf overlay applied). */
  async coinsAt(lock: Uint8Array): Promise<ChainCoin[]> {
    const [list, tip] = await Promise.all([
      this.rpc().performRequest('blockchain.scripthash.listunspent', scripthash(lock), 'include_tokens'),
      this.provider.getBlockHeight(),
    ]);
    const chain: ChainCoin[] = (list as Array<{ tx_hash: string; tx_pos: number; value: number; height: number; token_data?: { category: string; amount: string; nft?: { capability: 'none' | 'mutable' | 'minting'; commitment: string } } }>)
      .map(u => ({
        txid: u.tx_hash, vout: u.tx_pos, satoshis: BigInt(u.value),
        confirmations: u.height > 0 ? tip - u.height + 1 : 0,
        ...(u.token_data ? { token: { category: u.token_data.category, amount: BigInt(u.token_data.amount), ...(u.token_data.nft ? { nft: u.token_data.nft } : {}) } } : {}),
      }));
    this.prune();
    const lockHex = binToHex(lock);
    const seen = new Set(chain.map(c => `${c.txid}:${c.vout}`));
    const extra: ChainCoin[] = [];
    for (const [key, e] of this.created) {
      if (e.lock !== lockHex || seen.has(key)) continue;
      // Missing from Electrum's list: either Electrum hasn't seen our tx yet (keep
      // it), or it has and someone else already spent the coin (e.g. an outside
      // trade on a pool): then building on it would be a double spend. Drop it.
      // Only after a grace period: right after our own broadcast, Electrum can
      // know the tx while its coin listing still lags (what this overlay is for).
      if (Date.now() - e.at > Market.SETTLE_MS && await this.txKnown(e.coin.txid)) { this.created.delete(key); continue; }
      extra.push(e.coin);
    }
    return [...chain, ...extra].filter(c => !this.spent.has(`${c.txid}:${c.vout}`));
  }

  private async txKnown(txid: string): Promise<boolean> {
    try { await this.rpc().performRequest('blockchain.transaction.get', txid); return true; } catch { return false; }
  }

  /** Median time past of the last 11 blocks: the latest unix time a locktime can use and be accepted now. */
  async medianTimePast(): Promise<number> {
    return medianTimePastOf(this.provider);
  }

  private scriptCache = new Map<string, { at: number; scripts: PoolScriptRef[] }>();

  /** Pool scripts for a token (cached 5 min; the coins themselves are always read fresh). */
  private async poolScripts(category: string): Promise<PoolScriptRef[]> {
    const hit = this.scriptCache.get(category);
    if (hit && Date.now() - hit.at < 5 * 60_000) return hit.scripts;
    const found = this.network === 'mainnet' ? await discoverPoolScripts('mainnet', category) : await cauldronPoolScripts('chipnet', category);
    const all = new Map<string, PoolScriptRef>();
    for (const s of [...found, ...this.extra.filter(e => e.category === category).map(extraScript)]) all.set(binToHex(s.lockingBytecode), s);
    const scripts = [...all.values()];
    this.scriptCache.set(category, { at: Date.now(), scripts });
    return scripts;
  }

  // Pool reads, shared (bot only, poolCacheMs > 0): a popular token has dozens
  // of pools, one Electrum read each (~0.2 s per round trip from Railway), and
  // the Buy list, panels, auto-refresh and order watcher all want them. Reads
  // within poolCacheMs reuse the last result, and callers asking at the same
  // time share one read. Display and bot quotes only: the signer keeps 0 and
  // re-reads the chain before every trade.
  private poolCache = new Map<string, { at: number; pools: Pool[] }>();
  private poolInflight = new Map<string, Promise<Pool[]>>();
  static POOL_READ_CONCURRENCY = 24;

  /** Every live pool coin for a token (Cauldron + Guanaco), deepest first. `maxAgeMs` 0 forces a fresh chain read. */
  async pools(category: string, maxAgeMs = this.poolCacheMs): Promise<Pool[]> {
    if (maxAgeMs > 0) {
      const hit = this.poolCache.get(category);
      if (hit && Date.now() - hit.at <= maxAgeMs) return hit.pools;
      const running = this.poolInflight.get(category);
      if (running) return running;
    }
    const read = this.readPools(category).finally(() => { if (this.poolInflight.get(category) === read) this.poolInflight.delete(category); });
    if (this.poolCacheMs > 0) {
      this.poolInflight.set(category, read);
      void read.then(pools => this.poolCache.set(category, { at: Date.now(), pools }), () => undefined);
    }
    return read;
  }

  /**
   * Pools for display lists (Buy list, holdings): any cached read up to
   * `staleMs` old comes back at once (refreshed in the background when older
   * than poolCacheMs); only a token never read waits for the chain.
   */
  async poolsForDisplay(category: string, staleMs = 10 * 60_000): Promise<Pool[]> {
    const hit = this.poolCache.get(category);
    if (hit && Date.now() - hit.at <= staleMs) {
      if (Date.now() - hit.at > this.poolCacheMs) void this.pools(category).catch(() => undefined);
      return hit.pools;
    }
    return this.pools(category);
  }

  private async readPools(category: string): Promise<Pool[]> {
    const scripts = await this.poolScripts(category);
    const out: Pool[] = [];
    const n = Market.POOL_READ_CONCURRENCY;
    for (let i = 0; i < scripts.length; i += n) {
      await Promise.all(scripts.slice(i, i + n).map(async s => {
        for (const c of await this.coinsAt(s.lockingBytecode)) {
          if (c.token?.category !== category || c.token.nft) continue;
          out.push({ ownerPkh: s.ownerPkh, redeemScript: s.redeemScript, utxo: { txid: c.txid, vout: c.vout, satoshis: c.satoshis, token: c.token } });
        }
      }));
    }
    return out.sort((a, b) => (b.utxo.satoshis > a.utxo.satoshis ? 1 : b.utxo.satoshis < a.utxo.satoshis ? -1 : 0));
  }

  /** The deepest live pool for a token (by BCH reserve). */
  async bestPool(category: string): Promise<Pool | null> {
    return (await this.pools(category))[0] ?? null;
  }

  /** Best route for an order across all pools: buy = BCH to spend, sell = tokens. */
  async route(category: string, side: 'buy' | 'sell', size: bigint): Promise<Route | null> {
    return bestRoute(await this.pools(category), side, size, { legCost: LEG_COST });
  }

  private infoCache = new Map<string, { at: number; info: TokenInfo | null }>();
  private historyCache = new Map<string, { at: number; points: PricePoint[] }>();
  private metaCache = new Map<string, { at: number; meta: TokenMeta }>();
  private metaInflight = new Map<string, Promise<TokenMeta>>();

  /**
   * Decimals + icon for a token (cached 24 h; they practically never change).
   * Filled for free by tokenInfo(), which reads the same indexer record.
   * Indexer down or token unknown: decimals 0 (raw units), retried after 5 min.
   */
  async meta(category: string): Promise<TokenMeta> {
    const hit = this.metaCache.get(category);
    if (hit && Date.now() - hit.at < 24 * 3600_000) return hit.meta;
    const running = this.metaInflight.get(category);
    if (running) return running;
    const job = (async () => {
      try {
        const r = await fetch(`${CAULDRON_INDEXER[this.network]}/tokens/list_cached_by_ids?ids=${category}`, { signal: AbortSignal.timeout(8_000) });
        const list = (r.ok ? await r.json() : []) as IndexerToken[];
        const m = list.find(t => t.token_id === category);
        const meta = metaFromIndexer(m);
        // Unknown to the indexer: keep 0 decimals but look again in 5 min.
        this.metaCache.set(category, { at: m ? Date.now() : Date.now() - 24 * 3600_000 + 5 * 60_000, meta });
        return meta;
      } catch {
        const meta = { decimals: 0, icon: null };
        this.metaCache.set(category, { at: Date.now() - 24 * 3600_000 + 5 * 60_000, meta });
        return meta;
      } finally {
        this.metaInflight.delete(category);
      }
    })();
    this.metaInflight.set(category, job);
    return job;
  }

  /**
   * Token facts from Cauldron's indexer (cached 60 s): name/symbol if the token
   * publishes metadata, 24 h / 7 d change, pools and liquidity, listing age.
   * Informational only: trades always re-read the pool from the chain.
   */
  async tokenInfo(category: string): Promise<TokenInfo | null> {
    const hit = this.infoCache.get(category);
    if (hit && Date.now() - hit.at < 60_000) return hit.info;
    let info: TokenInfo | null = null;
    try {
      const [meta, pools] = await Promise.all([
        fetch(`${CAULDRON_INDEXER[this.network]}/tokens/list_cached_by_ids?ids=${category}`, { signal: AbortSignal.timeout(8_000) }).then(r => (r.ok ? r.json() : [])) as Promise<IndexerToken[]>,
        fetch(`${CAULDRON_INDEXER[this.network]}/pool/active?token=${category}`, { signal: AbortSignal.timeout(8_000) }).then(r => (r.ok ? r.json() : { active: [] })) as Promise<{ active?: Array<{ sats: number }> }>,
      ]);
      const m = meta.find(t => t.token_id === category);
      const tm = metaFromIndexer(m);
      if (m) this.metaCache.set(category, { at: Date.now(), meta: tm });
      const active = pools.active ?? [];
      const hasName = m && m.display_name && m.display_name !== category;
      info = {
        ...tm,
        name: hasName ? m!.display_name : null,
        symbol: m?.display_symbol || null,
        change24hPct: m ? m.change_24h_bp / 100 : null,
        change7dPct: m ? m.change_7d_bp / 100 : null,
        poolCount: active.length,
        liquiditySats: BigInt(active.reduce((t, p) => t + p.sats, 0)),
        listedAt: m?.first_pool_ts ? m.first_pool_ts * 1000 : null,
      };
    } catch {
      info = null; // indexer down: the panel just shows less
    }
    this.infoCache.set(category, { at: Date.now(), info });
    return info;
  }

  /**
   * Price history from Cauldron's indexer (cached 5 min): one average price
   * (sats per raw unit) per step, oldest first. The indexer skips steps
   * without trades; those carry the last price forward (a flat line is what
   * really happened). Display only. Empty when the indexer has nothing
   * (Guanaco-only tokens, most of chipnet) or is down.
   */
  async priceHistory(category: string, range: ChartRange): Promise<PricePoint[]> {
    if (!/^[0-9a-f]{64}$/.test(category)) return [];
    const key = `${category}:${range}`;
    const hit = this.historyCache.get(key);
    if (hit && Date.now() - hit.at < 5 * 60_000) return hit.points;
    const { span, step } = CHART_RANGES[range];
    const end = Math.floor(Date.now() / 1000);
    const start = end - span;
    let points: PricePoint[] = [];
    try {
      const r = await fetch(`${CAULDRON_INDEXER[this.network]}/price/${category}/history?start=${start}&end=${end}&stepsize=${step}`, { signal: AbortSignal.timeout(8_000) });
      const body = (r.ok ? await r.json() : { history: [] }) as { history?: Array<{ avg?: unknown; time?: unknown }> };
      const raw = (body.history ?? [])
        .map(h => ({ t: Number(h.time), p: Number(h.avg) }))
        .filter(x => Number.isFinite(x.t) && Number.isFinite(x.p) && x.p > 0)
        .sort((a, b) => a.t - b.t);
      for (const x of raw) {
        const last = points.at(-1);
        // Fill skipped steps with the last price (bounded: span / step steps at most).
        if (last) for (let t = last.t + step; t < x.t && points.length < 2_000; t += step) points.push({ t, p: last.p });
        points.push(x);
      }
    } catch {
      points = []; // indexer down: no chart, trading is unaffected
    }
    if (this.historyCache.size > 500) this.historyCache.clear(); // any pasted token id can be charted: stay bounded
    this.historyCache.set(key, { at: Date.now(), points });
    return points;
  }

  /**
   * Spot price at the deepest pool, plus every pool (for routed quotes).
   * `fresh`: read the chain now (a trade's quote); `display`: a cached read up
   * to 10 min old is fine (lists); otherwise up to poolCacheMs old.
   */
  async price(category: string, mode: 'fresh' | 'display' | 'normal' = 'normal'): Promise<{ price: number; pool: Pool; pools: Pool[] } | null> {
    const pools = mode === 'fresh' ? await this.pools(category, 0) : mode === 'display' ? await this.poolsForDisplay(category) : await this.pools(category);
    if (pools.length === 0) return null;
    return { price: spotPrice(pools[0].utxo.satoshis, pools[0].utxo.token!.amount), pool: pools[0], pools };
  }
}

interface IndexerToken {
  token_id: string; display_name: string; display_symbol: string;
  change_24h_bp: number; change_7d_bp: number; first_pool_ts: number;
  bcmr?: { token?: { decimals?: unknown }; uris?: { icon?: unknown } } | null;
}

/** Display facts from a token's published metadata (BCMR), as the indexer serves it. */
export interface TokenMeta {
  /** Decimal places for display (raw units / 10^decimals). 0 when unknown. */
  decimals: number;
  /** https icon URL from the metadata, or null. */
  icon: string | null;
}

/** Validates indexer metadata: decimals 0..18, icon only as a plain https URL. */
export function metaFromIndexer(t: IndexerToken | undefined): TokenMeta {
  const d = t?.bcmr?.token?.decimals;
  const icon = t?.bcmr?.uris?.icon;
  return {
    decimals: typeof d === 'number' && Number.isInteger(d) && d >= 0 && d <= 18 ? d : 0,
    icon: typeof icon === 'string' && icon.length <= 500 && /^https:\/\/[^\s"'<>]+$/.test(icon) ? icon : null,
  };
}

/** Chart ranges: how far back, and one point per `step` seconds. */
export const CHART_RANGES = {
  '1d': { span: 86_400, step: 900 },
  '7d': { span: 7 * 86_400, step: 3_600 },
  '30d': { span: 30 * 86_400, step: 14_400 },
} as const;
export type ChartRange = keyof typeof CHART_RANGES;
/** One chart point: unix seconds, average price in sats per raw token unit. */
export interface PricePoint { t: number; p: number }

export interface TokenInfo extends TokenMeta {
  name: string | null;
  symbol: string | null;
  change24hPct: number | null;
  change7dPct: number | null;
  poolCount: number;
  /** BCH side of all active Cauldron pools for the token (the token side is worth about the same). */
  liquiditySats: bigint;
  listedAt: number | null;
}

export interface Quote {
  out: bigint;
  /** Minty's fee in sats (already taken out of `out` for sells, out of the amount for buys). */
  fee: bigint;
  priceBefore: number;
  priceAfter: number;
  /** e.g. "Cauldron" or "Cauldron 62% + Guanaco 0.05% 38%". */
  venue: string;
  legs: number;
  /** Each pool's own fee (Cauldron 0.3%, Guanaco 0.01% to 1%), one per pool used. */
  poolFees: PoolFee[];
}

export interface PoolFee { kind: PoolKind; pct: number }
/** A pool's trading fee in %, from its script (what the pool contract enforces). */
export function poolFee(pool: Pool): PoolFee {
  const m = poolModel(pool);
  return { kind: m.kind, pct: (Number(m.feeNum) / Number(m.feeDen)) * 100 };
}

/** "Cauldron 62% + Guanaco 0.05% 38%" (pools of the same venue merged). */
export function describeRoute(r: Route): string {
  const total = r.legs.reduce((t, l) => t + l.cost, 0n);
  const by = new Map<string, bigint>();
  for (const l of r.legs) by.set(poolLabel(l.pool), (by.get(poolLabel(l.pool)) ?? 0n) + l.cost);
  if (by.size === 1) return `${[...by.keys()][0]}${r.legs.length > 1 ? ` (${r.legs.length} pools)` : ''}`;
  return [...by].sort((a, b) => (b[1] > a[1] ? 1 : -1)).map(([v, c]) => `${v} ${Math.round(Number((c * 100n) / (total || 1n)))}%`).join(' + ');
}

/**
 * Key-free routed quote for display; the signer re-routes from fresh chain
 * state. All pools fill in one atomic transaction. Sells subtract an estimated miner fee.
 */
export function quote(pools: Pool | Pool[], side: 'buy' | 'sell', amount: bigint, feeBps: bigint = platformFeeBps()): Quote {
  const list = Array.isArray(pools) ? pools : [pools];
  const size = side === 'buy' ? afterFee(amount, feeBps) : amount;
  const r = bestRoute(list, side, size, { legCost: LEG_COST });
  if (!r) throw new Error('no pool can fill this amount');
  const before = r.legs.map(l => spotPrice(l.pool.utxo.satoshis, l.pool.utxo.token!.amount));
  const after = r.legs.map(l => {
    const ps = side === 'buy' ? l.pool.utxo.satoshis + l.amount : l.pool.utxo.satoshis - (l.out + l.protocolFee);
    const pt = side === 'buy' ? l.pool.utxo.token!.amount - l.out : l.pool.utxo.token!.amount + l.amount;
    return spotPrice(ps, pt);
  });
  // Same base as the builder: BCH into the pools (buy) / paid out by the pools (sell).
  const base = side === 'buy' ? r.legs.reduce((t, l) => t + l.amount, 0n) : r.legs.reduce((t, l) => t + l.out + l.protocolFee, 0n);
  const raw = (base * feeBps) / 10_000n;
  const fee = raw >= 546n ? raw : 0n;
  const out = side === 'buy' ? r.out : r.out - fee - SELL_FEE_EST;
  return {
    out, fee, venue: describeRoute(r), legs: r.legs.length, poolFees: r.legs.map(l => poolFee(l.pool)),
    priceBefore: side === 'buy' ? Math.min(...before) : Math.max(...before),
    priceAfter: side === 'buy' ? Math.max(...after) : Math.min(...after),
  };
}

// ---------- % sells over several coins (shared by the bot's quotes and the signer) ----------

/**
 * How a % sell is split over the wallet's coins of one token. The total is
 * `bps` of ALL coins; it is filled from the largest coin first (fewest
 * transactions: one tx per coin used, each with its own miner fee), and each
 * coin stays within the vault's per-trade cap (`maxSellBps` of that coin).
 * A remainder under 1% of the order that would need one more coin is dropped
 * (one more tx costs more than it returns), except for 100% sells.
 * Returns one size per coin, aligned with `coinAmounts` (0 = coin not used).
 */
export function sellSizes(coinAmounts: bigint[], bps: bigint, maxSellBps: bigint = 10_000n): bigint[] {
  const total = coinAmounts.reduce((t, x) => t + x, 0n);
  let left = (total * bps) / 10_000n;
  const sizes = coinAmounts.map(() => 0n);
  const order = coinAmounts.map((a, i) => ({ a, i })).sort((x, y) => (y.a > x.a ? 1 : y.a < x.a ? -1 : x.i - y.i));
  const target = left;
  let used = 0;
  for (const { a, i } of order) {
    if (left <= 0n) break;
    const cap = maxSellBps >= 10_000n ? a : (a * maxSellBps) / 10_000n;
    const take = left < cap ? left : cap;
    // Everything still unsold is a sliver (under 1% of the order): another coin
    // would be a whole extra tx (~1,600 sats of miner fee), so sell that much
    // less instead. Judged on the whole remainder, never per coin, so at most 1%
    // of the order is ever skipped. A 100% sell takes everything.
    if (used > 0 && bps < 10_000n && left * 100n < target) break;
    sizes[i] = take;
    left -= take;
    used++;
  }
  return sizes;
}

/** Pool key used by the plan (a pool coin's outpoint). */
export const poolKey = (p: Pool) => `${p.utxo.txid}:${p.utxo.vout}`;

export interface PlannedTx { coinIndex: number; legs: Array<{ poolKey: string; amount: bigint; cost: bigint }>; cost: bigint; expected: bigint }

/**
 * Plans a whole order before anything is sent. A buy is one atomic tx; a sell
 * is one atomic tx per wallet coin (only one wallet coin can trade per tx).
 * Each tx is routed on SIMULATED pool states (earlier txs move the pools), so
 * its expected output is what it will really get: for sells, net of Minty's
 * fee and an estimated miner fee per tx. The signer checks its floor against
 * this, so quotes must use it too.
 */
export function planOrder(pools: Pool[], side: 'buy' | 'sell', sizes: bigint[], feeBps: bigint = platformFeeBps()): { txs: PlannedTx[]; expected: bigint } | null {
  const sim = new Map(pools.map(p => [poolKey(p), p]));
  const txs: PlannedTx[] = [];
  for (const [coinIndex, size] of sizes.entries()) {
    const keyOf = new Map([...sim].map(([k, p]) => [p, k]));
    const route = bestRoute([...sim.values()], side, size, { legCost: LEG_COST });
    if (!route) return null;
    const legs = [];
    for (const l of route.legs) {
      const key = keyOf.get(l.pool)!;
      const p = l.pool, t = p.utxo.token!;
      const q = side === 'buy'
        ? { sats: p.utxo.satoshis + l.amount, tokens: t.amount - l.out }
        : { sats: p.utxo.satoshis - (l.out + l.protocolFee), tokens: t.amount + l.amount };
      sim.set(key, { ...p, utxo: { ...p.utxo, satoshis: q.sats, token: { ...t, amount: q.tokens } } });
      legs.push({ poolKey: key, amount: l.amount, cost: l.cost });
    }
    const gross = route.legs.reduce((t, l) => t + l.out, 0n);
    const cost = legs.reduce((t, l) => t + l.cost, 0n);
    const feeBase = side === 'buy' ? route.legs.reduce((t, l) => t + l.amount, 0n) : route.legs.reduce((t, l) => t + l.out + l.protocolFee, 0n);
    const raw = (feeBase * feeBps) / 10_000n;
    const fee = raw >= 546n ? raw : 0n;
    txs.push({ coinIndex, legs, cost: cost + fee, expected: side === 'buy' ? gross : gross - fee - SELL_FEE_EST - LEG_COST * BigInt(legs.length - 1) });
  }
  return { txs, expected: txs.reduce((t, x) => t + x.expected, 0n) };
}

/**
 * Quote for a % sell exactly as the signer will plan it: same coin split, one
 * miner fee per tx. `out` is what the wallet should receive; apply slippage to
 * it for minOut. `display` is the single-route quote for prices and venue.
 */
export function sellQuote(pools: Pool | Pool[], coinAmounts: bigint[], bps: bigint, maxSellBps: bigint = 10_000n, feeBps: bigint = platformFeeBps()): { tokens: bigint; out: bigint; txs: number; display: Quote } | null {
  const list = Array.isArray(pools) ? pools : [pools];
  const sizes = sellSizes(coinAmounts, bps, maxSellBps).filter(s => s > 0n);
  const tokens = sizes.reduce((t, s) => t + s, 0n);
  if (tokens === 0n) return null;
  const plan = planOrder(list, 'sell', sizes, feeBps);
  if (!plan) return null;
  return { tokens, out: plan.expected, txs: plan.txs.length, display: quote(list, 'sell', tokens, feeBps) };
}
