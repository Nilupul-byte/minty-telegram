// Minty trading signer: the ONLY process that holds the vault trading key.
// Separate from the Telegram bot on purpose (its own env file, its own port,
// localhost only). The bot asks for a trade; the signer re-reads the vault and
// pool from the chain itself, checks its own policy, builds, signs and
// broadcasts. It never signs a transaction the bot built.
//
//   npm run signer          (reads .env.signer, not .env)
//
// Even if this process is fully compromised, the wallet covenants still cap
// what the key can do: proceeds return to the wallet, per-trade BCH loss cap,
// max sell %, allowlist, and the on-chain loss budget + trade count per
// window. See minty-vault/DESIGN.md and SECURITY-AUDIT.md.
//
// The trading key's own P2PKH address doubles as the operator wallet that
// pays to mint each new wallet's state NFT (~2,000 sats per wallet).
import { config } from 'dotenv';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { SignatureTemplate, type Utxo } from 'cashscript';
import { binToHex, cashAddressToLockingBytecode, decodeTransaction, encodeCashAddress, hash160, hexToBin } from '@bitauth/libauth';
import { allowlistRoot, DEFAULT_MAX_WITHDRAW_FEE } from '../vault/vendor/allowlist.js';
import { poolLock, type Pool } from '../vault/vendor/pools.js';
import { buildGenesis, buildMerge, buildTrade, buildWithdrawAmount, walletContracts, paramsToJson, TOKEN_COIN_SATS, type WalletParams, type WithdrawWhat } from '../vault/vendor/wallet.js';
import { parseWallet } from '../vault/wallet-record.js';
import { afterFee, LEG_COST, Market, platformFeeBps, SELL_FEE_EST, TRADE_FEE_RESERVE, type ChainCoin } from '../vault/market.js';
import { bestRoute } from '../vault/vendor/router.js';
import { fundContract, fundLock } from '../vault/wallet-record.js';
import { DEFAULT_GUARDRAILS, guardrailsFromJson, validateGuardrails, type GuardrailsJson } from '../vault/presets.js';
import { makeKeyRing } from './keys.js';
import { Ledger } from './ledger.js';
import { breakerLimitsFromEnv, CircuitBreaker } from './breaker.js';
import { checkTradeRequest, DailyCounter, type SignerPolicy, type TradeRequest, type TradeResult } from './policy.js';

config({ path: process.env.SIGNER_ENV_FILE ?? '.env.signer' });

function must(name: string): string {
  const v = process.env[name];
  if (!v) { console.error(`[signer] ${name} is required (in .env.signer)`); process.exit(1); }
  return v;
}

if (process.env.SIGNER_NETWORK !== 'chipnet') {
  console.error('[signer] SIGNER_NETWORK must be "chipnet" (draft vault contract, mainnet refused)');
  process.exit(1);
}
// Operator key: only pays for wallet creation (it is never a wallet's trading key).
const signer = new SignatureTemplate(must('SIGNER_TRADING_WIF'));
// Every wallet's trading key is derived from SIGNER_MASTER_SECRET (see keys.ts).
const keys = makeKeyRing({ masterHex: must('SIGNER_MASTER_SECRET'), network: 'chipnet' });
const secret = must('SIGNER_SHARED_SECRET');
if (secret.length < 32) { console.error('[signer] SIGNER_SHARED_SECRET must be at least 32 chars'); process.exit(1); }
const PORT = Number(process.env.SIGNER_PORT ?? 3100);

const parseList = (x: string) => x.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const allowlists = [parseList(must('SIGNER_ALLOWLIST'))];
for (const l of allowlists) allowlistRoot(l); // validates each list (size, duplicates)
const allowlist = allowlists[0];
const policy: SignerPolicy = {
  tradingPubkeyHex: binToHex(signer.getPublicKey()),
  allowlists,
  maxBuySats: BigInt(process.env.SIGNER_MAX_BUY_SATS ?? '1000000'),
  maxTradesPerVaultPerDay: Number(process.env.SIGNER_MAX_TRADES_PER_VAULT_PER_DAY ?? '500'),
  controls: p => keys.controls(p),
};
const operatorAddress = (encodeCashAddress({ prefix: 'bchtest', type: 'p2pkh', payload: hash160(signer.getPublicKey()) }) as { address: string }).address;
const operatorLock = (cashAddressToLockingBytecode(operatorAddress) as { bytecode: Uint8Array }).bytecode;
// Minty's platform fee: PLATFORM_FEE_BPS of the BCH side of every trade, to SIGNER_FEE_ADDRESS
// (defaults to the operator address). Paid inside the same atomic trade tx.
const feeBps = platformFeeBps();
const feeAddress = process.env.SIGNER_FEE_ADDRESS || operatorAddress;
const feeLock = lockOf(feeAddress);
const platformFee = feeBps > 0n ? { lockingBytecode: feeLock, bps: feeBps } : undefined;
const market = new Market({ network: 'chipnet', electrumHost: process.env.VAULT_ELECTRUM_HOST || undefined, extraPools: process.env.VAULT_EXTRA_POOLS });
const daily = new DailyCounter();

// Alerts go to Telegram if SIGNER_ALERT_BOT_TOKEN + SIGNER_ALERT_CHAT_ID are set, else the log.
async function alert(text: string) {
  console.warn(`[signer] ALERT ${text}`);
  const token = process.env.SIGNER_ALERT_BOT_TOKEN, chat = process.env.SIGNER_ALERT_CHAT_ID;
  if (!token || !chat) return;
  try {
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, text }), signal: AbortSignal.timeout(8_000),
    });
  } catch { /* the log line above is the fallback */ }
}
const breaker = new CircuitBreaker(breakerLimitsFromEnv(), { file: process.env.SIGNER_BREAKER_FILE ?? '.signer-breaker.json', alert });
const adminSecret = process.env.SIGNER_ADMIN_SECRET ?? '';
// Stats source of truth: every wallet created, trade and partial withdrawal (see ledger.ts).
const ledger = new Ledger(process.env.SIGNER_LEDGER_FILE ?? '.signer-ledger.jsonl');

function secretOk(header: string | string[] | undefined): boolean {
  if (typeof header !== 'string') return false;
  const a = createHash('sha256').update(header).digest();
  const b = createHash('sha256').update(secret).digest();
  return timingSafeEqual(a, b);
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => { size += c.length; if (size > 64_000) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
    req.on('error', reject);
  });
}

// One trade at a time: two trades must never pick the same vault or pool coin.
let chain: Promise<unknown> = Promise.resolve();
function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const next = chain.then(fn, fn);
  chain = next.catch(() => undefined);
  return next;
}

function lockOf(addr: string): Uint8Array {
  const r = cashAddressToLockingBytecode(addr);
  if (typeof r === 'string') throw new Error(r);
  return r.bytecode;
}

const asUtxo = (c: ChainCoin): Utxo => ({ txid: c.txid, vout: c.vout, satoshis: c.satoshis, ...(c.token ? { token: c.token } : {}) });

function broadcastError(err: unknown): TradeResult {
  const reason = (err instanceof Error ? err.message : String(err)).split('\n').filter(Boolean).pop()?.slice(0, 200) ?? 'unknown';
  console.error(`[signer] broadcast rejected: ${reason}`);
  // Locktime just ahead of the node's median time past: retry in a moment.
  if (/non-final/i.test(reason)) return { ok: false, code: 'locktime', message: 'the network clock has not caught up yet, retrying shortly' };
  if (/conflict|missing ?inputs|already spent/i.test(reason)) return { ok: false, code: 'stale_coin', message: 'a coin changed under us, retrying shortly' };
  return { ok: false, code: 'broadcast_failed', message: `the network rejected the trade (${reason})` };
}

async function executeTrade(req: TradeRequest): Promise<TradeResult> {
  const checked = checkTradeRequest(req, policy, daily);
  if (!checked.ok) return checked;
  const { vault, allowlist: walletAllowlist } = checked;
  const fund = fundContract(vault, market.provider);
  if (daily.count(fund.address) >= policy.maxTradesPerVaultPerDay) {
    return { ok: false, code: 'daily_limit', message: 'daily trade limit for this wallet reached' };
  }
  return executeWalletTrade(req, vault.params, walletAllowlist, fund.address, fundLock(vault, market.provider));
}

// ---- Trades: routed across pools, all pools of a trade in ONE atomic tx (MintyVault v1.2) ----

interface Leg { venueSats: Record<string, bigint>; txid: string; venue: string; tokens: bigint; sats: bigint; protocolFee: bigint; platformFee: bigint; minerFee: bigint; vaultSatsDelta: bigint; priceBefore: number; priceAfter: number; spent: bigint; count: bigint; nextCoin: ChainCoin; nextPools: Pool[]; pools: number }

/** One wallet trade through 1..3 pools, atomically: every pool fills or none does. */
async function tradeTx(params: WalletParams, allowlist: string[], lock: Uint8Array, coin: ChainCoin, legs: Array<{ pool: Pool; amount: bigint }>, side: 'buy' | 'sell', minOut: bigint): Promise<Leg | TradeResult> {
  const contracts = walletContracts(params, market.provider);
  const stateLock = lockOf(contracts.state.tokenAddress);
  const stateCoin = (await market.coinsAt(stateLock)).find(c => c.token?.category === params.stateCategory && c.token.nft?.capability === 'mutable');
  if (!stateCoin) return { ok: false, code: 'no_state', message: "the wallet's state NFT was not found (still being created?)" };
  const locktime = (await market.medianTimePast()) - 1; // final only when strictly below MTP
  let t;
  try {
    // buildTrade runs every input script (pools, wallet, state) in the VM and refuses to return a tx that fails.
    t = buildTrade({
      provider: market.provider, params, contracts, vaultUtxo: asUtxo(coin), stateUtxo: asUtxo(stateCoin),
      legs, side, minOut, tradingSigner: keys.signerFor(params)!, allowlist, locktime, platformFee,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, code: /price moved/.test(msg) ? 'slippage' : /budget|trade count/.test(msg) ? 'budget' : 'rejected', message: msg };
  }
  const hex = t.tx.build();
  let txid: string;
  try {
    txid = await market.provider.sendRawTransaction(hex);
  } catch (err) {
    return broadcastError(err);
  }
  market.noteBroadcast(txid, [coin, stateCoin, ...t.legs.map(l => l.pool.utxo)], [
    { vout: t.nextVaultOutput.vout, lock, satoshis: t.nextVaultOutput.satoshis, token: t.nextVaultOutput.token },
    { vout: t.nextStateOutput.vout, lock: stateLock, satoshis: t.nextStateOutput.satoshis, token: t.nextStateOutput.token },
    ...(t.changeOutput ? [{ vout: t.changeOutput.vout, lock, satoshis: t.changeOutput.satoshis }] : []),
    ...t.legs.map(l => ({ vout: l.next.vout, lock: poolLock(l.pool), satoshis: l.next.satoshis, token: l.next.token })),
  ]);
  return {
    txid, venue: t.venue, tokens: t.tokens, sats: t.sats, protocolFee: t.protocolFee, platformFee: t.platformFee, minerFee: t.minerFee, vaultSatsDelta: t.vaultSatsDelta,
    priceBefore: t.priceBefore, priceAfter: t.priceAfter, spent: t.stateAfter.spent, count: t.stateAfter.count,
    nextCoin: { txid, ...t.nextVaultOutput, confirmations: 0 },
    venueSats: t.legs.reduce((m, l) => { m[l.venue] = (m[l.venue] ?? 0n) + (side === 'buy' ? l.amount : l.out); return m; }, {} as Record<string, bigint>),
    // In the order the caller passed them (buildTrade may reorder pools).
    nextPools: legs.map(l => { const o = t.legs.find(x => x.pool === l.pool)!; return { ...l.pool, utxo: { txid, ...o.next } }; }),
    pools: t.legs.length,
  };
}

const isLeg = (x: Leg | TradeResult): x is Leg => !('ok' in x);

/** Merges the two largest BCH-only coins until one covers `need` (max 4 merges). Returns the coin or a refusal. */
async function cashCoinFor(params: WalletParams, lock: Uint8Array, need: bigint): Promise<ChainCoin | TradeResult> {
  const contracts = walletContracts(params, market.provider);
  for (let i = 0; ; i++) {
    const cash = (await market.coinsAt(lock)).filter(c => !c.token).sort((a, b) => Number(b.satoshis - a.satoshis));
    const fit = [...cash].reverse().find(c => c.satoshis >= need);
    if (fit) return fit;
    const total = cash.reduce((t, c) => t + c.satoshis, 0n);
    if (cash.length < 2 || total < need + 1_000n || i >= 4) {
      return total > 0n
        ? { ok: false, code: 'too_small', message: `this wallet has ${total} sats of free BCH, need ${need}` }
        : { ok: false, code: 'no_coin', message: 'this wallet has no free BCH (deposit to it)' };
    }
    const tb = buildMerge({ provider: market.provider, params, contracts, a: asUtxo(cash[0]), b: asUtxo(cash[1]), tradingSigner: keys.signerFor(params)! });
    const hex = tb.build();
    let txid: string;
    try { txid = await market.provider.sendRawTransaction(hex); } catch (err) { return broadcastError(err); }
    const out = decodeTransaction(hexToBin(hex));
    if (typeof out === 'string') return { ok: false, code: 'internal', message: out };
    market.noteBroadcast(txid, [cash[0], cash[1]], [{ vout: 0, lock, satoshis: out.outputs[0].valueSatoshis }]);
    console.log(`[signer] merged 2 BCH coins -> ${out.outputs[0].valueSatoshis} sats (${txid})`);
  }
}

const outpoint = (p: Pool) => `${p.utxo.txid}:${p.utxo.vout}`;

interface PlannedTx { coinIndex: number; legs: Array<{ poolKey: string; amount: bigint; cost: bigint }>; cost: bigint; expected: bigint }

/**
 * Plans the whole order before anything is sent. A buy is one atomic tx; a %
 * sell is one atomic tx per token coin the wallet holds (only one wallet coin
 * can trade per tx). Each tx is routed on SIMULATED pool states (earlier txs
 * move the pools), so its expected output is what it will really get. The
 * total floor is checked once up front; each tx then gets a floor in
 * proportion to its own expected output.
 */
function planOrder(pools: Pool[], side: 'buy' | 'sell', sizes: bigint[]): { txs: PlannedTx[]; expected: bigint } | null {
  const sim = new Map(pools.map(p => [outpoint(p), p]));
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
    // Sells: net of Minty's fee and a conservative miner fee, as the wallet receives it.
    txs.push({ coinIndex, legs, cost: cost + fee, expected: side === 'buy' ? gross : gross - fee - SELL_FEE_EST - LEG_COST * BigInt(legs.length - 1) });
  }
  return { txs, expected: txs.reduce((t, x) => t + x.expected, 0n) };
}

async function executeWalletTrade(req: TradeRequest, params: WalletParams, allowlist: string[], fundAddress: string, lock: Uint8Array): Promise<TradeResult> {
  const done: Leg[] = [];
  let failure: TradeResult | null = null;
  const noPool: TradeResult = { ok: false, code: 'no_pool', message: 'no pool found for this token (Cauldron or Guanaco)' };
  const minOut = BigInt(req.minOut);

  // What to trade: buys spend one amount; a % sell covers every coin of the token.
  let coins: ChainCoin[] = [];
  let sizes: bigint[];
  if (req.side === 'buy') {
    // Minty's fee comes out of the amount the user typed: route what's left.
    sizes = [afterFee(BigInt(req.amount), feeBps)];
  } else {
    const held = (await market.coinsAt(lock)).filter(c => c.token?.category === req.category && !c.token.nft).sort((a, b) => Number(b.token!.amount - a.token!.amount));
    if (held.length === 0) return { ok: false, code: 'no_tokens', message: 'the wallet holds none of this token' };
    const plan = req.amountKind === 'bps'
      ? held.map(c => ({ c, amt: (c.token!.amount * BigInt(req.amount)) / 10_000n })).filter(x => x.amt > 0n)
      : [{ c: held[0], amt: BigInt(req.amount) < held[0].token!.amount ? BigInt(req.amount) : held[0].token!.amount }];
    if (plan.length === 0) return { ok: false, code: 'too_small', message: 'sell amount rounds to zero' };
    coins = plan.map(x => x.c);
    sizes = plan.map(x => x.amt);
  }

  // Plan from fresh chain reads (never the bot's quote), check the floor once.
  const pools = await market.pools(req.category);
  const order = planOrder(pools, req.side, sizes);
  if (!order) return noPool;
  if (order.expected < minOut) return { ok: false, code: 'slippage', message: `price moved: best route gives ${order.expected} ${req.side === 'buy' ? 'tokens' : 'sats'}, minimum was ${minOut}` };

  // Circuit breaker: the BCH side of this order (buy: BCH spent; sell: BCH expected back).
  const stop = breaker.check(fundAddress, req.side === 'buy' ? BigInt(req.amount) : order.expected, params.maxLossPerWindowSats);
  if (stop) return { ok: false, ...stop };

  const live = new Map(pools.map(p => [outpoint(p), p])); // plan pool key -> its current coin
  for (const pt of order.txs) {
    const floor = order.expected > 0n ? (pt.expected * minOut) / order.expected : 0n;
    const coin = req.side === 'buy'
      ? await cashCoinFor(params, lock, pt.cost + TRADE_FEE_RESERVE + LEG_COST * BigInt(pt.legs.length) + TOKEN_COIN_SATS + 1_000n)
      : coins[pt.coinIndex];
    if ('ok' in coin) { failure = coin; break; }
    const legs = pt.legs.map(l => ({ pool: live.get(l.poolKey)!, amount: l.amount }));
    const r = await tradeTx(params, allowlist, lock, coin, legs, req.side, floor);
    if (!isLeg(r)) { failure = r; break; }
    done.push(r);
    breaker.record(fundAddress, r.sats + r.platformFee);
    pt.legs.forEach((l, i) => live.set(l.poolKey, r.nextPools[i])); // pools' new coins, for the next tx
  }

  if (done.length === 0) return failure ?? { ok: false, code: 'internal', message: 'nothing traded' };
  for (let i = 0; i < done.length; i++) daily.add(fundAddress);
  const last = done[done.length - 1];
  const sum = (f: (l: Leg) => bigint) => done.reduce((t, l) => t + f(l), 0n).toString();
  const venues = [...new Set(done.flatMap(l => l.venue.split(' + ')))];
  ledger.append({
    type: 'trade', at: Date.now(), wallet: fundAddress, side: req.side, category: req.category,
    tokens: sum(l => l.tokens), sats: sum(l => l.sats), platformFee: sum(l => l.platformFee), protocolFee: sum(l => l.protocolFee),
    minerFee: sum(l => l.minerFee), vaultSatsDelta: sum(l => l.vaultSatsDelta), txids: done.map(l => l.txid), venues,
    venueSats: Object.fromEntries(Object.entries(done.reduce((m, l) => { for (const [v, x] of Object.entries(l.venueSats)) m[v] = (m[v] ?? 0n) + x; return m; }, {} as Record<string, bigint>)).map(([v, x]) => [v, x.toString()])),
  });
  console.log(`[signer] ${req.side} ${req.category.slice(0, 8)} via ${venues.join(' + ')}: ${done.length}/${order.txs.length} tx(s), ${done.reduce((t, l) => t + l.pools, 0)} pool fill(s), last ${last.txid}${failure && !failure.ok ? ` (partial: ${failure.code} ${failure.message})` : ''}`);
  return {
    ok: true, txid: last.txid, side: req.side, category: req.category,
    tokens: sum(l => l.tokens), sats: sum(l => l.sats), minerFee: sum(l => l.minerFee), vaultSatsDelta: sum(l => l.vaultSatsDelta),
    protocolFee: sum(l => l.protocolFee),
    platformFee: sum(l => l.platformFee),
    priceBefore: done[0].priceBefore, priceAfter: last.priceAfter,
    budgetSpent: last.spent.toString(), budgetTrades: last.count.toString(),
    venues,
    ...(done.length > 1 ? { txids: done.map(l => l.txid) } : {}),
    ...(failure ? { partial: true } : {}),
  };
}

// ---- Withdraw an amount (withdrawSome needs the trading key) ----
// Safe to offer: the covenant only lets the money go to the wallet's fixed
// withdrawal address or back into the wallet. Same auth as /trade.

export interface WithdrawRequest {
  vault: unknown;
  sats?: string;
  category?: string;
  tokens?: string;
}
export type WithdrawResult =
  | { ok: true; txid: string; sentSats: string; sentTokens: string; fee: string }
  | { ok: false; code: string; message: string };

async function withdrawSome(req: WithdrawRequest): Promise<WithdrawResult> {
  let w;
  try { w = parseWallet(req.vault as never); } catch { return { ok: false, code: 'bad_vault', message: 'not a valid wallet record' }; }
  if (!keys.controls(w.params)) return { ok: false, code: 'wrong_key', message: 'this wallet uses a different trading key' };
  let what: WithdrawWhat;
  try {
    if (req.category !== undefined) {
      if (!/^[0-9a-f]{64}$/.test(req.category) || !/^[1-9][0-9]{0,30}$/.test(req.tokens ?? '')) throw new Error();
      what = { category: req.category, tokens: BigInt(req.tokens!) };
    } else {
      if (!/^[1-9][0-9]{0,15}$/.test(req.sats ?? '')) throw new Error();
      what = { sats: BigInt(req.sats!) };
    }
  } catch { return { ok: false, code: 'bad_request', message: 'bad amount' }; }
  const contracts = walletContracts(w.params, market.provider);
  const lock = lockOf(contracts.fund.address);
  const coins = await market.coinsAt(lock);
  let plan;
  try {
    plan = buildWithdrawAmount({ provider: market.provider, params: w.params, contracts, utxos: coins.map(asUtxo), what, tradingSigner: keys.signerFor(w.params)! });
  } catch (err) {
    return { ok: false, code: 'rejected', message: err instanceof Error ? err.message : String(err) };
  }
  const hex = plan.tx.build();
  let txid: string;
  try { txid = await market.provider.sendRawTransaction(hex); } catch (err) {
    const r = broadcastError(err);
    return r.ok ? { ok: false, code: 'internal', message: 'unexpected' } : r;
  }
  const tx = decodeTransaction(hexToBin(hex));
  if (typeof tx !== 'string') {
    const spent = tx.inputs.map(i => ({ txid: binToHex(i.outpointTransactionHash), vout: i.outpointIndex }));
    market.noteBroadcast(txid, spent, plan.rest ? [{ vout: plan.rest.vout, lock, satoshis: plan.rest.satoshis, token: plan.rest.token }] : []);
  }
  ledger.append({ type: 'withdraw', at: Date.now(), wallet: contracts.fund.address, sats: plan.sentSats.toString(), ...('category' in what ? { category: what.category, tokens: what.tokens.toString() } : {}), txid });
  console.log(`[signer] withdrew ${'sats' in what ? `${what.sats} sats` : `${what.tokens} of ${what.category.slice(0, 8)}`} from ${contracts.fund.address.slice(0, 20)}… (${txid})`);
  return { ok: true, txid, sentSats: plan.sentSats.toString(), sentTokens: plan.sentTokens.toString(), fee: plan.fee.toString() };
}

// ---- New wallet: mint its state NFT ----

export interface NewVaultRequest {
  withdrawLockingBytecode: string;
  /** Omitted = the Default preset. */
  guardrails?: GuardrailsJson;
}

const bounds = {
  maxWindowSats: BigInt(process.env.SIGNER_MAX_WINDOW_SATS ?? '1000000000'),
  maxTradesPerWindow: BigInt(process.env.SIGNER_MAX_TRADES_PER_WINDOW ?? '1000'),
};

async function newVault(req: NewVaultRequest): Promise<{ ok: true; vault: ReturnType<typeof paramsToJson>; genesisTxid: string } | { ok: false; code: string; message: string }> {
  if (typeof req?.withdrawLockingBytecode !== 'string' || !/^[0-9a-f]{40,80}$/i.test(req.withdrawLockingBytecode)) {
    return { ok: false, code: 'bad_request', message: 'bad withdrawLockingBytecode' };
  }
  let g0 = DEFAULT_GUARDRAILS;
  if (req.guardrails) {
    try { g0 = guardrailsFromJson(req.guardrails); } catch { return { ok: false, code: 'bad_request', message: 'bad guardrails' }; }
  }
  const invalid = validateGuardrails(g0, bounds);
  if (invalid) return { ok: false, code: 'bad_guardrails', message: invalid };

  // Genesis needs an operator coin at vout 0; if there isn't one, make it with a self-send (both at 0-conf).
  const coins = (await market.coinsAt(operatorLock)).filter(c => !c.token);
  let seed = coins.find(c => c.vout === 0 && c.satoshis >= 3_000n);
  if (!seed) {
    const biggest = coins.sort((a, b) => Number(b.satoshis - a.satoshis))[0];
    if (!biggest || biggest.satoshis < 4_000n) return { ok: false, code: 'operator_needs_funding', message: `signer operator wallet ${operatorAddress} needs tBCH to create vaults` };
    const { TransactionBuilder } = await import('cashscript');
    const tb = new TransactionBuilder({ provider: market.provider }).addInput(asUtxo(biggest), signer.unlockP2PKH()).addOutput({ to: operatorAddress, amount: biggest.satoshis - 500n });
    const prepTxid = await market.provider.sendRawTransaction(tb.build());
    market.noteBroadcast(prepTxid, [biggest], [{ vout: 0, lock: operatorLock, satoshis: biggest.satoshis - 500n }]);
    seed = { txid: prepTxid, vout: 0, satoshis: biggest.satoshis - 500n, confirmations: 0 };
  }

  const g = buildGenesis({
    provider: market.provider,
    base: {
      withdrawLockingBytecode: hexToBin(req.withdrawLockingBytecode),
      // Its own key, derived from the category this genesis will create (= the seed coin's txid).
      tradingKey: keys.walletPubkey(seed.txid),
      allowlistRoot: allowlistRoot(allowlist),
      allowAnyToken: g0.allowAnyToken,
      maxTradeLossSats: g0.maxTradeLossSats,
      maxSellBps: g0.maxSellBps,
      maxWithdrawFee: DEFAULT_MAX_WITHDRAW_FEE,
      maxLossPerWindowSats: g0.maxLossPerWindowSats,
      maxTradesPerWindow: g0.maxTradesPerWindow,
      windowSeconds: g0.windowSeconds,
    },
    operatorUtxo: asUtxo(seed),
    operatorSigner: signer,
    operatorAddress,
  });
  let txid: string;
  try {
    txid = await market.provider.sendRawTransaction(g.tx.build());
  } catch (err) {
    const r = broadcastError(err);
    return r.ok ? { ok: false, code: 'internal', message: 'unexpected' } : r;
  }
  const decoded = decodeTransaction(hexToBin(g.tx.build()));
  if (typeof decoded !== 'string') {
    market.noteBroadcast(txid, [seed], [
      { vout: 0, lock: operatorLock, satoshis: decoded.outputs[0].valueSatoshis },
      { vout: 1, lock: lockOf(g.contracts.state.tokenAddress), satoshis: decoded.outputs[1].valueSatoshis, token: { category: g.params.stateCategory, amount: 0n, nft: { capability: 'mutable', commitment: binToHex(decoded.outputs[1].token!.nft!.commitment) } } },
    ]);
  }
  ledger.append({ type: 'wallet', at: Date.now(), wallet: g.contracts.fund.address, stateCategory: g.params.stateCategory, txid, maxTradeLossSats: g.params.maxTradeLossSats.toString(), maxLossPerWindowSats: g.params.maxLossPerWindowSats.toString() });
  console.log(`[signer] new wallet ${g.contracts.fund.address} (state ${g.params.stateCategory.slice(0, 8)}…) genesis ${txid}`);
  return { ok: true, vault: paramsToJson(g.params), genesisTxid: txid };
}

const server = createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/health') return send(res, 200, { ok: true, tradingKey: policy.tradingPubkeyHex, operatorAddress, paused: breaker.status.paused });
  // Admin: breaker status / resume. Separate secret from the bot's, so a compromised bot can't unpause.
  if (req.url === '/admin/status' || req.url === '/admin/resume') {
    if (adminSecret.length < 32) return send(res, 404, { ok: false, code: 'not_found' });
    const h = req.headers['x-admin-secret'];
    const ok = typeof h === 'string' && timingSafeEqual(createHash('sha256').update(h).digest(), createHash('sha256').update(adminSecret).digest());
    if (!ok) return send(res, 401, { ok: false, code: 'unauthorized' });
    if (req.url === '/admin/resume' && req.method === 'POST') breaker.resume();
    return send(res, 200, { ok: true, ...breaker.status, limits: breaker.limits });
  }
  // Ledger for the stats page (read-only; same auth as the bot).
  if (req.method === 'GET' && req.url?.startsWith('/ledger')) {
    if (!secretOk(req.headers['x-signer-secret'])) return send(res, 401, { ok: false, code: 'unauthorized' });
    const since = Number(new URL(req.url, 'http://x').searchParams.get('since') ?? 0) || 0;
    return send(res, 200, { ok: true, events: ledger.read(since) });
  }
  if (req.method !== 'POST' || !['/trade', '/new-vault', '/withdraw'].includes(req.url ?? '')) return send(res, 404, { ok: false, code: 'not_found' });
  if (!secretOk(req.headers['x-signer-secret'])) return send(res, 401, { ok: false, code: 'unauthorized' });
  let body: unknown;
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    return send(res, 400, { ok: false, code: 'bad_request', message: 'invalid JSON' });
  }
  try {
    const result = req.url === '/trade'
      ? await serialized(() => executeTrade(body as TradeRequest))
      : req.url === '/withdraw'
        ? await serialized(() => withdrawSome(body as WithdrawRequest))
        : await serialized(() => newVault(body as NewVaultRequest));
    send(res, 200, result);
  } catch (err) {
    console.error(`[signer] ${req.url} failed:`, err);
    send(res, 200, { ok: false, code: 'internal', message: 'the signer hit an error' });
  }
});

// Localhost only: the bot talks to the signer on the same machine/private network.
server.listen(PORT, process.env.SIGNER_HOST ?? '127.0.0.1', () => {
  console.log(`=== Minty signer on ${process.env.SIGNER_HOST ?? '127.0.0.1'}:${PORT} (chipnet) ===`);
  console.log(`[signer] operator key ${policy.tradingPubkeyHex}, allowlist ${allowlist.length} token(s), max buy ${policy.maxBuySats} sats`);
  console.log(`[signer] operator wallet (funds v1 vault creation): ${operatorAddress}`);
  console.log(`[signer] platform fee ${Number(feeBps) / 100}% -> ${feeAddress}`);
  console.log('[signer] trading keys: one per wallet, derived from SIGNER_MASTER_SECRET');
  const b = breaker.status;
  console.log(`[signer] circuit breaker: ${breaker.limits.globalSatsPerHour} sats / ${breaker.limits.globalTradesPerHour} trades per hour overall, ${breaker.limits.walletSatsPerHour} sats per wallet${b.paused ? ` -- PAUSED since ${new Date(b.since!).toISOString()}: ${b.reason}` : ''}${adminSecret.length >= 32 ? '' : ' (no SIGNER_ADMIN_SECRET: resume by deleting the breaker file + restart)'}`);
});
