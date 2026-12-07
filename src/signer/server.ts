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
import { poolLabel, poolLock, spotPrice, type Pool } from '../vault/vendor/pools.js';
import { bestRoute } from '../vault/vendor/router.js';
import { buildGenesis, buildMerge, buildTrade, buildWithdrawAmount, spendable, walletContracts, paramsToJson, TOKEN_COIN_SATS, type WalletParams, type WithdrawWhat } from '../vault/vendor/wallet.js';
import { parseWallet } from '../vault/wallet-record.js';
import { afterFee, LEG_COST, Market, planOrder, platformFeeBps, poolKey, sellSizes, TRADE_FEE_RESERVE, type ChainCoin } from '../vault/market.js';
import { fundContract, fundLock } from '../vault/wallet-record.js';
import { DEFAULT_GUARDRAILS, guardrailsFromJson, validateGuardrails, type GuardrailsJson } from '../vault/presets.js';
import { makeKeyRing } from './keys.js';
import { buildCancelOrder, buildFillOrder, buildPlaceOrder, orderContract, orderFor, type Order } from '../vault/vendor/order.js';
import { orderPriceSane, splitMinOut, validOrderCoin, type OrderCloseResult, type OrderCoin, type OrderPlaceRequest, type OrderPlaceResult, type OrderRefRequest } from './orders.js';
import { Ledger } from './ledger.js';
import { breakerLimitsFromEnv, CircuitBreaker } from './breaker.js';
import { checkTradeRequest, DailyCounter, parseAllowlists, type SignerPolicy, type TradeRequest, type TradeResult } from './policy.js';
import { netInfo, parseNetwork } from '../network.js';

config({ path: process.env.SIGNER_ENV_FILE ?? '.env.signer' });

function must(name: string): string {
  const v = process.env[name];
  if (!v) { console.error(`[signer] ${name} is required (in .env.signer)`); process.exit(1); }
  return v;
}

// Chipnet by default; mainnet only with MINTY_MAINNET_ACK (see src/network.ts).
const netCheck = parseNetwork(process.env.SIGNER_NETWORK, process.env.MINTY_MAINNET_ACK);
if (!netCheck.ok) {
  console.error(`[signer] SIGNER_NETWORK: ${netCheck.error}`);
  process.exit(1);
}
const NETWORK = netCheck.network;
const NET = netInfo(NETWORK);
// Operator key: only pays for wallet creation (it is never a wallet's trading key).
const signer = new SignatureTemplate(must('SIGNER_TRADING_WIF'));
// Every wallet's trading key is derived from SIGNER_MASTER_SECRET (see keys.ts).
const keys = makeKeyRing({ masterHex: must('SIGNER_MASTER_SECRET'), network: NETWORK });
const secret = must('SIGNER_SHARED_SECRET');
if (secret.length < 32) { console.error('[signer] SIGNER_SHARED_SECRET must be at least 32 chars'); process.exit(1); }
const PORT = Number(process.env.SIGNER_PORT ?? 3100);

// Current list first (new wallets), then older ones so their wallets keep trading (see parseAllowlists).
let allowlists: string[][];
try { allowlists = parseAllowlists(must('SIGNER_ALLOWLIST'), process.env.SIGNER_ALLOWLIST_PREVIOUS ?? ''); } catch (err) {
  console.error(`[signer] SIGNER_ALLOWLIST / SIGNER_ALLOWLIST_PREVIOUS: ${(err as Error).message}`);
  process.exit(1);
}
const allowlist = allowlists[0];
const policy: SignerPolicy = {
  tradingPubkeyHex: binToHex(signer.publicKey),
  allowlists,
  maxBuySats: BigInt(process.env.SIGNER_MAX_BUY_SATS ?? '1000000'),
  maxTradesPerVaultPerDay: Number(process.env.SIGNER_MAX_TRADES_PER_VAULT_PER_DAY ?? '500'),
  controls: p => keys.controls(p),
};
const operatorAddress = (encodeCashAddress({ prefix: NET.prefix, type: 'p2pkh', payload: hash160(signer.publicKey) }) as { address: string }).address;
const operatorLock = (cashAddressToLockingBytecode(operatorAddress) as { bytecode: Uint8Array }).bytecode;
// Minty's platform fee: PLATFORM_FEE_BPS of the BCH side of every trade, to SIGNER_FEE_ADDRESS
// (defaults to the operator address). Paid inside the same atomic trade tx.
const feeBps = platformFeeBps();
const feeAddress = process.env.SIGNER_FEE_ADDRESS || operatorAddress;
if (!feeAddress.toLowerCase().startsWith(`${NET.prefix}:`)) {
  console.error(`[signer] SIGNER_FEE_ADDRESS must be a ${NET.prefix}: address on ${NETWORK}`);
  process.exit(1);
}
const feeLock = lockOf(feeAddress);
const platformFee = feeBps > 0n ? { lockingBytecode: feeLock, bps: feeBps } : undefined;
const market = new Market({ network: NETWORK, electrumHost: process.env.VAULT_ELECTRUM_HOST || undefined, extraPools: process.env.VAULT_EXTRA_POOLS });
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
    // A % of ALL coins, filled from the largest coin first (fewest txs, one miner fee each);
    // the bot's quotes use the same split (sellQuote in market.ts).
    const split = req.amountKind === 'bps' ? sellSizes(held.map(c => c.token!.amount), BigInt(req.amount), params.maxSellBps) : [];
    const plan = req.amountKind === 'bps'
      ? held.map((c, i) => ({ c, amt: split[i] })).filter(x => x.amt > 0n)
      : [{ c: held[0], amt: BigInt(req.amount) < held[0].token!.amount ? BigInt(req.amount) : held[0].token!.amount }];
    if (plan.length === 0) return { ok: false, code: 'too_small', message: 'sell amount rounds to zero' };
    coins = plan.map(x => x.c);
    sizes = plan.map(x => x.amt);
  }

  // Plan from fresh chain reads (never the bot's quote), check the floor once.
  const pools = await market.pools(req.category);
  const order = planOrder(pools, req.side, sizes, feeBps);
  if (!order) return noPool;
  if (order.expected < minOut) return { ok: false, code: 'slippage', message: `price moved: best route gives ${order.expected} ${req.side === 'buy' ? 'tokens' : 'sats'}, minimum was ${minOut}` };

  // Circuit breaker: the BCH side of this order (buy: BCH spent; sell: BCH expected back).
  const stop = breaker.check(fundAddress, req.side === 'buy' ? BigInt(req.amount) : order.expected, params.maxLossPerWindowSats);
  if (stop) return { ok: false, ...stop };

  const live = new Map(pools.map(p => [poolKey(p), p])); // plan pool key -> its current coin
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
    if (!biggest || biggest.satoshis < 4_000n) return { ok: false, code: 'operator_needs_funding', message: `signer operator wallet ${operatorAddress} needs ${NET.unit} to create vaults` };
    const { TransactionBuilder } = await import('cashscript');
    const tb = new TransactionBuilder({ provider: market.provider }).addInput(spendable(asUtxo(biggest), operatorLock), signer.unlockP2PKH()).addOutput({ to: operatorAddress, amount: biggest.satoshis - 500n });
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

// ---- On-chain limit orders (MintyOrder) ----
// place: a budgeted wallet trade into an order coin (same policy, breaker and
// budget as a spot trade of that size). fill: keyless, through the pools, only
// at the order's price or better (the contract enforces it). cancel: trading
// key, the coin back into the wallet. The keyless refund (to the owner's own
// address) needs no signer: minty-vault's rescue tool does it.

/** A trade-style refusal as an order refusal. */
const refusal = (r: TradeResult): { ok: false; code: string; message: string } => (r.ok ? { ok: false, code: 'internal', message: 'unexpected' } : r);

async function placeOrder(req: OrderPlaceRequest): Promise<OrderPlaceResult> {
  const checked = checkTradeRequest({ vault: req.vault, side: req.side, category: req.category, amount: req.amount, amountKind: req.side === 'sell' ? 'bps' : undefined, minOut: req.minOut }, policy, daily);
  if (!checked.ok) return refusal(checked);
  const { vault } = checked;
  const params = vault.params;
  const fund = fundContract(vault, market.provider);
  const lock = fundLock(vault, market.provider);
  if (daily.count(fund.address) >= policy.maxTradesPerVaultPerDay) return { ok: false, code: 'daily_limit', message: 'daily trade limit for this wallet reached' };
  const contracts = walletContracts(params, market.provider);
  const stateLock = lockOf(contracts.state.tokenAddress);
  const minOut = BigInt(req.minOut);
  const pools = await market.pools(req.category);
  if (pools.length === 0) return { ok: false, code: 'no_pool', message: 'no pool found for this token (Cauldron or Guanaco)' };
  const tradingSigner = keys.signerFor(params)!;
  const terms = (m: bigint) => ({ side: req.side, category: req.category, minOut: m });
  const out: OrderCoin[] = [];
  let platformFeeSum = 0n, minerFeeSum = 0n, last: { spent: bigint; count: bigint } | null = null;

  if (req.side === 'buy') {
    const amount = BigInt(req.amount);
    // What a fill can route: the order coin minus the token coin's BCH and a fee
    // reserve, minus Minty's fee (charged at fill, not here: a cancelled order costs nothing).
    const usable = afterFee(amount - TOKEN_COIN_SATS - TRADE_FEE_RESERVE, feeBps);
    if (usable <= 0n) return { ok: false, code: 'too_small', message: 'order too small' };
    const market0 = planOrder(pools, 'buy', [usable], 0n)?.expected ?? 0n;
    if (!orderPriceSane(minOut, market0)) return { ok: false, code: 'bad_price', message: `order price is far below market (asks ${minOut}, market gives ${market0})` };
    const stop = breaker.check(fund.address, amount, params.maxLossPerWindowSats);
    if (stop) return { ok: false, ...stop };
    const coin = await cashCoinFor(params, lock, amount + 3_000n);
    if ('ok' in coin) return refusal(coin);
    const st = (await market.coinsAt(stateLock)).find(c => c.token?.category === params.stateCategory && c.token.nft?.capability === 'mutable');
    if (!st) return { ok: false, code: 'no_state', message: "the wallet's state NFT was not found" };
    let p;
    try {
      p = buildPlaceOrder({ provider: market.provider, params, contracts, vaultUtxo: asUtxo(coin), stateUtxo: asUtxo(st), terms: terms(minOut), amount, tradingSigner, locktime: (await market.medianTimePast()) - 1 });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, code: /budget|trade count/.test(msg) ? 'budget' : 'rejected', message: msg };
    }
    let txid: string;
    try { txid = await market.provider.sendRawTransaction(p.tx.build()); } catch (err) { return refusal(broadcastError(err)); }
    market.noteBroadcast(txid, [coin, st], [
      { vout: p.nextVaultOutput.vout, lock, satoshis: p.nextVaultOutput.satoshis },
      { vout: p.nextStateOutput.vout, lock: stateLock, satoshis: p.nextStateOutput.satoshis, token: p.nextStateOutput.token },
      { vout: p.orderOutput.vout, lock: lockOf(p.orderAddress), satoshis: p.orderOutput.satoshis },
    ]);
    daily.add(fund.address);
    breaker.record(fund.address, amount);
    ledger.append({ type: 'order', at: Date.now(), wallet: fund.address, action: 'place', side: 'buy', category: req.category, txid, orderTxid: txid, orderVout: p.orderOutput.vout, minOut: minOut.toString(), sats: p.loss.toString(), platformFee: p.platformFee.toString(), minerFee: p.minerFee.toString() });
    out.push({ side: 'buy', category: req.category, minOut: minOut.toString(), minCoinSats: p.order.minCoinSats.toString(), maxFee: p.order.maxFee.toString(), refundDelay: p.order.refundDelay.toString(), txid, vout: p.orderOutput.vout, satoshis: p.orderOutput.satoshis.toString() });
    platformFeeSum += p.platformFee; minerFeeSum += p.minerFee; last = p.stateAfter;
  } else {
    // Take-profit: bps of every coin of the token, largest first; one order coin per wallet coin.
    const held = (await market.coinsAt(lock)).filter(c => c.token?.category === req.category && !c.token.nft).sort((a, b) => Number(b.token!.amount - a.token!.amount));
    if (held.length === 0) return { ok: false, code: 'no_tokens', message: 'the wallet holds none of this token' };
    const sizes = sellSizes(held.map(c => c.token!.amount), BigInt(req.amount), params.maxSellBps);
    const plan = held.map((c, i) => ({ c, amt: sizes[i] })).filter(x => x.amt > 0n);
    if (plan.length === 0) return { ok: false, code: 'too_small', message: 'order amount rounds to zero' };
    const market0 = planOrder(pools, 'sell', plan.map(x => x.amt), feeBps)?.expected ?? 0n;
    if (!orderPriceSane(minOut, market0)) return { ok: false, code: 'bad_price', message: `order price is far below market (asks ${minOut} sats, market gives ${market0})` };
    const mins = splitMinOut(minOut, plan.map(x => x.amt));
    for (const [i, { c, amt }] of plan.entries()) {
      const sponsorCoin = (await market.coinsAt(operatorLock)).filter(x => !x.token && x.satoshis >= 6_000n).sort((a, b) => Number(a.satoshis - b.satoshis))[0];
      if (!sponsorCoin) { if (out.length) break; return { ok: false, code: 'operator_needs_funding', message: `operator wallet ${operatorAddress} needs BCH to place take-profit orders` }; }
      const st = (await market.coinsAt(stateLock)).find(x => x.token?.category === params.stateCategory && x.token.nft?.capability === 'mutable');
      if (!st) return { ok: false, code: 'no_state', message: "the wallet's state NFT was not found" };
      let p;
      try {
        p = buildPlaceOrder({ provider: market.provider, params, contracts, vaultUtxo: asUtxo(c), stateUtxo: asUtxo(st), terms: terms(mins[i]), amount: amt, tradingSigner, locktime: (await market.medianTimePast()) - 1, sponsor: { utxo: asUtxo(sponsorCoin), signer, address: operatorAddress } });
      } catch (err) {
        if (out.length) break;
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, code: /budget|trade count/.test(msg) ? 'budget' : 'rejected', message: msg };
      }
      let txid: string;
      try { txid = await market.provider.sendRawTransaction(p.tx.build()); } catch (err) { if (out.length) break; return refusal(broadcastError(err)); }
      market.noteBroadcast(txid, [c, st, sponsorCoin], [
        { vout: p.nextVaultOutput.vout, lock, satoshis: p.nextVaultOutput.satoshis, token: p.nextVaultOutput.token },
        { vout: p.nextStateOutput.vout, lock: stateLock, satoshis: p.nextStateOutput.satoshis, token: p.nextStateOutput.token },
        { vout: p.orderOutput.vout, lock: lockOf(p.orderAddress), satoshis: p.orderOutput.satoshis, token: p.orderOutput.token },
        ...(p.sponsorChange ? [{ vout: p.sponsorChange.vout, lock: operatorLock, satoshis: p.sponsorChange.satoshis }] : []),
      ]);
      daily.add(fund.address);
      ledger.append({ type: 'order', at: Date.now(), wallet: fund.address, action: 'place', side: 'sell', category: req.category, txid, orderTxid: txid, orderVout: p.orderOutput.vout, minOut: mins[i].toString(), tokens: amt.toString(), minerFee: p.minerFee.toString() });
      out.push({ side: 'sell', category: req.category, minOut: mins[i].toString(), minCoinSats: p.order.minCoinSats.toString(), maxFee: p.order.maxFee.toString(), refundDelay: p.order.refundDelay.toString(), txid, vout: p.orderOutput.vout, satoshis: p.orderOutput.satoshis.toString(), tokens: amt.toString() });
      minerFeeSum += p.minerFee; last = p.stateAfter;
    }
  }
  console.log(`[signer] order placed: ${req.side} ${req.category.slice(0, 8)} x${out.length} (${out.map(o => o.txid.slice(0, 10)).join(', ')})`);
  return { ok: true, orders: out, platformFee: platformFeeSum.toString(), minerFee: minerFeeSum.toString(), budgetSpent: (last?.spent ?? 0n).toString(), budgetTrades: (last?.count ?? 0n).toString() };
}

/** The order (parameters bound to this wallet) and its coin, re-read from the chain. */
async function orderAndCoin(r: OrderRefRequest): Promise<{ order: Order; coin: ChainCoin; params: WalletParams; fundAddress: string } | { ok: false; code: string; message: string }> {
  if (!validOrderCoin(r?.order)) return { ok: false, code: 'bad_request', message: 'bad order' };
  let vault;
  try { vault = parseWallet(r.vault); } catch { return { ok: false, code: 'bad_request', message: 'bad vault params' }; }
  if (!keys.controls(vault.params)) return { ok: false, code: 'not_my_vault', message: 'vault is not controlled by this signer' };
  const contracts = walletContracts(vault.params, market.provider);
  const o = r.order;
  const order = orderFor(vault.params, contracts, { side: o.side, category: o.category, minOut: BigInt(o.minOut), minCoinSats: BigInt(o.minCoinSats), maxFee: BigInt(o.maxFee), refundDelay: BigInt(o.refundDelay) });
  const addr = orderContract(order, market.provider).tokenAddress;
  const coin = (await market.coinsAt(lockOf(addr))).find(c => c.txid === o.txid && c.vout === o.vout);
  if (!coin) return { ok: false, code: 'gone', message: 'the order coin is gone (filled, cancelled or refunded)' };
  return { order, coin, params: vault.params, fundAddress: contracts.fund.address };
}

async function fillOrder(r: OrderRefRequest): Promise<TradeResult> {
  const found = await orderAndCoin(r);
  if ('ok' in found) return found;
  const { order, coin, fundAddress } = found;
  const pools = await market.pools(order.category);
  // Minty's fee is charged at fill. Buy orders placed before 2026-11-22 paid it
  // at placement (their 'place' ledger entry shows it): never charge those twice.
  // Unknown placement (no ledger entry): no fee, in the user's favor.
  const placed = ledger.read(0).find(e => e.type === 'order' && e.action === 'place' && e.orderTxid === coin.txid && e.orderVout === coin.vout) as Extract<ReturnType<Ledger['read']>[number], { type: 'order' }> | undefined;
  const chargeFee = !!platformFee && (order.side === 'sell' || (!!placed && BigInt(placed.platformFee ?? '0') === 0n));
  // Route what the coin can give: a buy spends its BCH (minus the wallet's token coin, fees and Minty's fee), a sell its tokens.
  const buyBudget = coin.satoshis - order.minCoinSats - TRADE_FEE_RESERVE;
  const size = order.side === 'buy' ? (chargeFee ? afterFee(buyBudget, feeBps) : buyBudget) : coin.token?.amount ?? 0n;
  if (size <= 0n) return { ok: false, code: 'too_small', message: 'order coin too small to fill' };
  const route = bestRoute(pools, order.side, size, { legCost: LEG_COST });
  if (!route) return { ok: false, code: 'no_pool', message: 'no pool for this token' };
  let f;
  try {
    f = buildFillOrder({ provider: market.provider, order, orderUtxo: asUtxo(coin), legs: route.legs.map(l => ({ pool: l.pool, amount: l.amount })), ...(chargeFee ? { platformFee } : {}) });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, code: /price not reached/.test(msg) ? 'not_reached' : 'rejected', message: msg };
  }
  const hex = f.tx.build();
  let txid: string;
  try { txid = await market.provider.sendRawTransaction(hex); } catch (err) { return broadcastError(err); }
  const decoded = decodeTransaction(hexToBin(hex));
  if (typeof decoded !== 'string') {
    market.noteBroadcast(txid, [coin, ...route.legs.map(l => l.pool.utxo)], [
      ...route.legs.map((l, i) => ({ vout: i, lock: poolLock(l.pool), satoshis: decoded.outputs[i].valueSatoshis, token: { category: order.category, amount: decoded.outputs[i].token!.amount } })),
      { vout: f.walletOutput.vout, lock: order.walletLockingBytecode, satoshis: f.walletOutput.satoshis, token: f.walletOutput.token },
    ]);
  }
  // Prices per raw unit (the bot shows them per whole token): best pool before, worst pool after.
  const before = route.legs.map(l => spotPrice(l.pool.utxo.satoshis, l.pool.utxo.token!.amount));
  const after = typeof decoded !== 'string' ? route.legs.map((_, i) => spotPrice(decoded.outputs[i].valueSatoshis, decoded.outputs[i].token!.amount)) : before;
  const priceBefore = order.side === 'buy' ? Math.min(...before) : Math.max(...before);
  const priceAfter = order.side === 'buy' ? Math.max(...after) : Math.min(...after);
  // PnL: the wallet's BCH change over the order's life = what came back now minus what left at placement.
  const leftAtPlace = order.side === 'buy' ? BigInt(placed?.sats ?? coin.satoshis.toString()) : 0n;
  const vaultSatsDelta = f.walletOutput.satoshis - leftAtPlace;
  const venues = [...new Set(route.legs.map(l => poolLabel(l.pool)))];
  ledger.append({
    type: 'trade', at: Date.now(), wallet: fundAddress, side: order.side, category: order.category,
    tokens: f.tokens.toString(), sats: f.sats.toString(), platformFee: (f.platformFee + BigInt(placed?.platformFee ?? '0')).toString(), protocolFee: f.protocolFee.toString(),
    minerFee: (f.minerFee + BigInt(placed?.minerFee ?? '0')).toString(), vaultSatsDelta: vaultSatsDelta.toString(), txids: [txid], venues,
  });
  ledger.append({ type: 'order', at: Date.now(), wallet: fundAddress, action: 'fill', side: order.side, category: order.category, txid, orderTxid: coin.txid, orderVout: coin.vout, minOut: order.minOut.toString(), tokens: f.tokens.toString(), sats: f.sats.toString(), minerFee: f.minerFee.toString(), platformFee: f.platformFee.toString() });
  console.log(`[signer] order filled: ${order.side} ${order.category.slice(0, 8)} -> ${f.out} (${txid})`);
  return { ok: true, txid, side: order.side, category: order.category, tokens: f.tokens.toString(), sats: f.sats.toString(), minerFee: f.minerFee.toString(), vaultSatsDelta: vaultSatsDelta.toString(), priceBefore, priceAfter, platformFee: f.platformFee.toString(), protocolFee: f.protocolFee.toString(), venues, txids: [txid] };
}

async function cancelOrder(r: OrderRefRequest): Promise<OrderCloseResult> {
  const found = await orderAndCoin(r);
  if ('ok' in found) return found;
  const { order, coin, params, fundAddress } = found;
  let tb;
  try { tb = buildCancelOrder({ provider: market.provider, order, orderUtxo: asUtxo(coin), tradingSigner: keys.signerFor(params)! }); } catch (err) {
    return { ok: false, code: 'rejected', message: err instanceof Error ? err.message : String(err) };
  }
  const hex = tb.build();
  let txid: string;
  try { txid = await market.provider.sendRawTransaction(hex); } catch (err) { const e = broadcastError(err); return e.ok ? { ok: false, code: 'internal', message: 'unexpected' } : e; }
  const decoded = decodeTransaction(hexToBin(hex));
  if (typeof decoded !== 'string') market.noteBroadcast(txid, [coin], [{ vout: 0, lock: order.walletLockingBytecode, satoshis: decoded.outputs[0].valueSatoshis, ...(coin.token ? { token: coin.token } : {}) }]);
  ledger.append({ type: 'order', at: Date.now(), wallet: fundAddress, action: 'cancel', side: order.side, category: order.category, txid, orderTxid: coin.txid, orderVout: coin.vout, minOut: order.minOut.toString() });
  return { ok: true, txid };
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
  if (req.method !== 'POST' || !['/trade', '/new-vault', '/withdraw', '/order/place', '/order/fill', '/order/cancel'].includes(req.url ?? '')) return send(res, 404, { ok: false, code: 'not_found' });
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
      : req.url === '/order/place' ? await serialized(() => placeOrder(body as OrderPlaceRequest))
      : req.url === '/order/fill' ? await serialized(() => fillOrder(body as OrderRefRequest))
      : req.url === '/order/cancel' ? await serialized(() => cancelOrder(body as OrderRefRequest))
      : req.url === '/withdraw'
        ? await serialized(() => withdrawSome(body as WithdrawRequest))
        : await serialized(() => newVault(body as NewVaultRequest));
    // Log refusals too (code + message only, never request contents): the bot's reply goes to the user, not to a log.
    if (result && typeof result === 'object' && 'ok' in result && result.ok === false) console.warn(`[signer] ${req.url} refused: ${(result as { code: string }).code} ${(result as { message?: string }).message ?? ''}`.slice(0, 300));
    send(res, 200, result);
  } catch (err) {
    console.error(`[signer] ${req.url} failed:`, err);
    send(res, 200, { ok: false, code: 'internal', message: 'the signer hit an error' });
  }
});

// Localhost only: the bot talks to the signer on the same machine/private network.
server.listen(PORT, process.env.SIGNER_HOST ?? '127.0.0.1', () => {
  console.log(`=== Minty signer on ${process.env.SIGNER_HOST ?? '127.0.0.1'}:${PORT} (${NETWORK}) ===`);
  console.log(`[signer] operator key ${policy.tradingPubkeyHex}, allowlist ${allowlist.length} token(s) + ${allowlists.length - 1} older list(s), max buy ${policy.maxBuySats} sats`);
  console.log(`[signer] operator wallet (funds v1 vault creation): ${operatorAddress}`);
  console.log(`[signer] platform fee ${Number(feeBps) / 100}% -> ${feeAddress}`);
  console.log('[signer] trading keys: one per wallet, derived from SIGNER_MASTER_SECRET');
  const b = breaker.status;
  console.log(`[signer] circuit breaker: ${breaker.limits.globalSatsPerHour} sats / ${breaker.limits.globalTradesPerHour} trades per hour overall, ${breaker.limits.walletSatsPerHour} sats per wallet${b.paused ? ` -- PAUSED since ${new Date(b.since!).toISOString()}: ${b.reason}` : ''}${adminSecret.length >= 32 ? '' : ' (no SIGNER_ADMIN_SECRET: resume by deleting the breaker file + restart)'}`);
});
