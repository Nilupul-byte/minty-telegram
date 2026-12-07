import { makeMoney } from '../fiat.js';
import type { TradeResult } from '../../signer/policy.js';
// Trading commands, limit-order watcher, and signer policy. No network: the
// market, signer and order store are fakes; the pool math is the real one.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { hexToBin } from '@bitauth/libauth';
import { parseBchAmount, parsePercent, parseTrigger, parseLevels, fmtBch, fmtPrice, fmtSmall } from '../trade-parse.js';
import { handleTradeCommand, orderMinOutFor, resolveToken, triggered, type TradeDeps, type UserVault } from '../trade-commands.js';
import { orderFilledText, runOrderTick, resetArmed, type WatcherDeps } from '../order-watcher.js';
import { quote, planOrder, sellQuote, sellSizes } from '../../vault/market.js';
import { checkTradeRequest, DailyCounter, type SignerPolicy, type TradeRequest } from '../../signer/policy.js';
import { allowlistRoot } from '../../vault/vendor/allowlist.js';
import { paramsToJson, type WalletParams } from '../../vault/vendor/wallet.js';
import type { Pool } from '../../vault/vendor/pools.js';
import type { TelegramOrderRow } from '../../db/index.js';

const TEST = '6e250a6e9eabb23216cfebbd93925f82871bfa6273c949f3e4a3d8c1e34c12a6';
const BIG = '671be63ce6c0b55147bf3b885694206ccabc8bb3fb0dd369b6822305d46c89ac';
const TRADING_PUB = '02' + '11'.repeat(32);
const ALLOW = [TEST, BIG];

const params: WalletParams = {
  withdrawLockingBytecode: hexToBin('76a914' + '00'.repeat(20) + '88ac'),
  stateCategory: 'cd'.repeat(32),
  tradingKey: hexToBin(TRADING_PUB),
  allowlistRoot: allowlistRoot(ALLOW),
  allowAnyToken: false,
  maxTradeLossSats: 1_000_000n,
  maxSellBps: 5000n,
  maxWithdrawFee: 2000n,
  maxLossPerWindowSats: 5_000_000n,
  maxTradesPerWindow: 100n,
  windowSeconds: 86_400n,
};
const vault: UserVault = { params, json: paramsToJson(params) };

describe('price text', () => {
  it('never shows e-notation: 4 significant digits, subscript zero count from 4 zeros', () => {
    expect(fmtPrice(11.9148)).toBe('11.9148');
    expect(fmtPrice(0.5)).toBe('0.5');
    expect(fmtPrice(0.01234)).toBe('0.01234');
    expect(fmtPrice(0.0002462)).toBe('0.0002462');
    expect(fmtPrice(0.00002462)).toBe('0.0₄2462');
    expect(fmtPrice(1.234e-7)).toBe('0.0₆1234');
    expect(fmtPrice(3e-12)).toBe('0.0₁₁3');
    // Rounding carries into the next power of ten.
    expect(fmtSmall(0.000099996)).toBe('0.0001');
    expect(fmtSmall(0)).toBe('0');
    expect(fmtPrice(1e-9)).not.toMatch(/e/);
  });
});

describe('parsing', () => {
  it('amounts', () => {
    expect(parseBchAmount('0.005')).toBe(500_000n);
    expect(parseBchAmount('1')).toBe(100_000_000n);
    expect(parseBchAmount('.01tbch')).toBe(1_000_000n);
    expect(parseBchAmount('50000sats')).toBe(50_000n);
    expect(parseBchAmount('0')).toBeNull();
    expect(parseBchAmount('-1')).toBeNull();
    expect(parseBchAmount('0.000000001')).toBeNull();
    expect(fmtBch(500_000n)).toBe('0.005 tBCH');
  });
  it('percent and levels', () => {
    expect(parsePercent('25%')).toBe(2500n);
    expect(parsePercent('12.5')).toBe(1250n);
    expect(parsePercent('101%')).toBeNull();
    expect(parsePercent('0')).toBeNull();
    expect(parseLevels('10,25,50')).toEqual([10, 25, 50]);
    expect(parseLevels('-10,-25')).toEqual([10, 25]);
    expect(parseLevels('10,10')).toBeNull();
  });
  it('triggers: relative and absolute', () => {
    expect(parseTrigger('-10%', 5)!.price).toBeCloseTo(4.5);
    expect(parseTrigger('+25%', 4)!.price).toBeCloseTo(5);
    expect(parseTrigger('@3.2', 5)!.price).toBe(3.2);
    expect(parseTrigger('-100%', 5)).toBeNull();
    expect(parseTrigger('abc', 5)).toBeNull();
  });
  it('token lookup by name or id prefix', () => {
    const book = { list: [{ category: TEST, name: 'TEST' }, { category: BIG, name: null }] };
    expect(resolveToken(book, 'test')).toEqual({ category: TEST, label: 'TEST' });
    expect(resolveToken(book, '671be6')).toMatchObject({ category: BIG });
    expect(resolveToken(book, 'ffff')).toHaveProperty('error');
  });
});

function pool(sats: bigint, tokens: bigint): Pool {
  return { ownerPkh: new Uint8Array(20), utxo: { txid: '00'.repeat(32), vout: 0, satoshis: sats, token: { category: TEST, amount: tokens } } };
}

function makeDeps(over: Partial<TradeDeps> = {}) {
  const orders: TelegramOrderRow[] = [];
  let id = 0;
  let coinN = 0;
  const signer = { trade: vi.fn(async (req: TradeRequest) => ({ ok: true as const, txid: 'ab'.repeat(32), side: req.side, category: req.category, tokens: '1000', sats: req.side === 'buy' ? req.amount : '5000', minerFee: '1200', vaultSatsDelta: '-1', priceBefore: 5, priceAfter: 5.1 })) ,
    placeOrder: vi.fn(async (req: { side: 'buy' | 'sell'; category: string; amount: string; minOut: string }) => ({
      ok: true as const, platformFee: '0', minerFee: '500', budgetSpent: '0', budgetTrades: '1',
      orders: [{ side: req.side, category: req.category, minOut: req.minOut, minCoinSats: '3000', maxFee: '1000', refundDelay: '144', txid: (++coinN).toString(16).padStart(64, '0'), vout: 2, satoshis: req.side === 'buy' ? req.amount : '2000', ...(req.side === 'sell' ? { tokens: '5000' } : {}) }],
    })),
    fillOrder: vi.fn(async (_v: unknown, c: { side: 'buy' | 'sell'; category: string }) => ({ ok: true as const, txid: 'cd'.repeat(32), side: c.side, category: c.category, tokens: '1000', sats: '5000', minerFee: '800', vaultSatsDelta: '-1', priceBefore: 5, priceAfter: 5 }) as TradeResult),
    cancelOrder: vi.fn(async () => ({ ok: true as const, txid: 'ef'.repeat(32) }) as { ok: true; txid: string } | { ok: false; code: string; message: string }),
  };
  let p = pool(5_200_000n, 1_000_000n);
  const deps: TradeDeps = {
    tokens: { list: [{ category: TEST, name: 'TEST' }, { category: BIG, name: null }] },
    price: async c => (c === TEST ? { price: Number(p.utxo.satoshis) / Number(p.utxo.token!.amount), pool: p } : null),
    quote,
    vaultCoins: async () => [{ txid: '11'.repeat(32), vout: 0, satoshis: 800_000n, confirmations: 3, token: { category: TEST, amount: 10_000n } }],
    signer,
    orders: {
      // Same numbering as the DB: per user, never reused.
      create: o => { const num = orders.filter(x => x.user_id === o.user_id).length + 1; orders.push({ ...o, id: ++id, num, status: 'open', note: null, txid: null, created_at: '', updated_at: '' }); return num; },
      list: (u, st) => orders.filter(o => o.user_id === u && (st === 'all' || o.status === st)),
      cancel: (u, i) => { let n = 0; for (const o of orders) if (o.user_id === u && o.status === 'open' && (i === null || o.num === i)) { o.status = 'cancelled'; n++; } return n; },
    },
    ...over,
  };
  return { deps, orders, signer, setPool: (np: Pool) => { p = np; } };
}

const cmd = (deps: TradeDeps, command: string, args = '', v: UserVault | null = vault) =>
  handleTradeCommand(deps, { userId: 1, chatId: 1, command, args, vault: v });

describe('trade commands', () => {
  it('a token with decimals: quotes in whole tokens, @price per whole token (stored per raw unit)', async () => {
    const { deps, orders } = makeDeps({ tokenMeta: async () => ({ decimals: 2, icon: null }) });
    const q = await cmd(deps, 'buy', 'TEST 0.001');
    expect(q).toMatch(/about [\d,]+\.\d+ TEST/); // whole tokens, with decimals
    expect(q).toMatch(/Price 520/); // 5.2 sats per raw unit = 520 per whole token
    const r = await cmd(deps, 'limit', 'buy TEST 0.001 @400');
    expect(r).toContain('at or below 400 sats');
    expect(orders.at(-1)!.trigger_price).toBeCloseTo(4); // what the watcher compares with pool prices
  });

  it('text-command orders are tied to the wallet they were placed from', async () => {
    const { deps, orders } = makeDeps();
    await handleTradeCommand(deps, { userId: 1, chatId: 1, command: 'limit', args: 'buy TEST 0.001 -10%', vault, walletId: 3 });
    await handleTradeCommand(deps, { userId: 1, chatId: 1, command: 'tp', args: 'TEST 25% 25,50', vault, walletId: 3 });
    expect(orders.length).toBe(3);
    expect(orders.every(o => o.wallet_id === 3)).toBe(true);
  });

  it('/buy quotes, and only /confirm sends the intent to the signer', async () => {
    const { deps, signer } = makeDeps();
    const q = await cmd(deps, 'buy', 'TEST 0.001');
    expect(q).toContain('/confirm');
    expect(signer.trade).not.toHaveBeenCalled();
    const done = await cmd(deps, 'confirm');
    expect(done).toContain('Bought');
    const req = signer.trade.mock.calls[0][0];
    expect(req).toMatchObject({ side: 'buy', category: TEST, amount: '100000' });
    expect(BigInt(req.minOut)).toBeGreaterThan(0n);
    expect(await cmd(deps, 'confirm')).toContain('Nothing to confirm');
  });

  it('/sell is in percent of the holding and respects the vault sell cap', async () => {
    const { deps, signer } = makeDeps();
    expect(await cmd(deps, 'sell', 'TEST 60%')).toContain('at most 50%');
    expect(await cmd(deps, 'sell', 'TEST 25%')).toContain('sell 2,500 of your 10,000');
    await cmd(deps, 'confirm');
    expect(signer.trade.mock.calls[0][0]).toMatchObject({ side: 'sell', amount: '2500', amountKind: 'bps' });
  });

  it('refuses a buy over the vault per-trade cap', async () => {
    const { deps } = makeDeps();
    expect(await cmd(deps, 'buy', 'TEST 0.02')).toContain('per-trade cap');
  });

  it('needs a vault and a signer', async () => {
    const { deps } = makeDeps();
    expect(await cmd(deps, 'buy', 'TEST 0.001', null)).toContain('vault first');
    expect(await cmd({ ...deps, signer: null }, 'buy', 'TEST 0.001')).toContain('not switched on');
  });

  it('/dip places one on-chain buy order per level below the price, /tp one take-profit per level above', async () => {
    const { deps, orders, signer } = makeDeps();
    expect(await cmd(deps, 'dip', 'TEST 0.001 10,25,50')).toContain('(on-chain)');
    expect(orders.map(o => [o.side, o.direction, Math.round(o.trigger_price * 100) / 100])).toEqual([
      ['buy', 'below', 4.68], ['buy', 'below', 3.9], ['buy', 'below', 2.6],
    ]);
    expect(signer.placeOrder).toHaveBeenCalledTimes(3);
    expect(JSON.parse(orders[0].onchain!)).toHaveLength(1); // the order's coin is remembered
    await cmd(deps, 'tp', 'TEST 25% 25,100');
    expect(orders.slice(3).map(o => [o.side, o.direction, o.amount, o.kind])).toEqual([['sell', 'above', '2500', 'tp'], ['sell', 'above', '2500', 'tp']]);
  });

  it('the on-chain minimum matches the trigger, with Minty\'s fee taken at fill', async () => {
    const { deps, signer } = makeDeps();
    await cmd(deps, 'limit', 'buy TEST 0.001 @4');
    const req = signer.placeOrder.mock.calls[0][0];
    // 100,000 sats minus the token coin (3,000) and fee reserve (2,000) = 95,000; the fill routes it after Minty's 1%: 94,059 / 4 sats per token
    expect(req).toMatchObject({ side: 'buy', category: TEST, amount: '100000' });
    expect(BigInt(req.minOut)).toBe(BigInt(Math.floor(94_059 / 4)));
    expect(orderMinOutFor('sell', 10_000n, 6, 100n)).toBe((60_000n * 10_000n) / 10_100n - 2_000n);
  });

  it('stop-losses are gone: /stop and /limit sell below the price are refused; /limit buy above the price too', async () => {
    const { deps, orders, signer } = makeDeps();
    expect(await cmd(deps, 'stop', 'TEST 50% 20')).toContain('not available');
    expect(await cmd(deps, 'limit', 'sell TEST 50% -20%')).toContain("isn't above");
    expect(await cmd(deps, 'limit', 'buy TEST 0.001 +10%')).toContain("isn't below");
    expect(orders).toHaveLength(0);
    expect(signer.placeOrder).not.toHaveBeenCalled();
  });

  it('a refused placement records no order', async () => {
    const { deps, orders, signer } = makeDeps();
    signer.placeOrder.mockResolvedValueOnce({ ok: false, code: 'bad_price', message: 'x' } as never);
    expect(await cmd(deps, 'limit', 'buy TEST 0.001 -10%')).toContain('giveaway');
    expect(orders).toHaveLength(0);
  });

  it('/cancel and /orders', async () => {
    const { deps } = makeDeps();
    await cmd(deps, 'limit', 'buy TEST 0.001 -10%');
    expect(await cmd(deps, 'orders')).toContain('#1 limit');
    expect(await cmd(deps, 'cancel', '1')).toContain('back to your wallet');
    expect(await cmd(deps, 'orders')).toContain('No open orders');
  });
});

describe('order execution', () => {
  it('triggers by direction', () => {
    expect(triggered({ direction: 'below', trigger_price: 4 } as TelegramOrderRow, 3.9)).toBe(true);
    expect(triggered({ direction: 'below', trigger_price: 4 } as TelegramOrderRow, 4.1)).toBe(false);
    expect(triggered({ direction: 'above', trigger_price: 6 } as TelegramOrderRow, 6)).toBe(true);
  });
});

describe('order watcher (on-chain orders)', () => {
  let h: ReturnType<typeof makeDeps>;
  let notes: string[];
  let wd: WatcherDeps;
  beforeEach(() => {
    h = makeDeps();
    notes = [];
    wd = {
      ...h.deps,
      open: () => h.orders.filter(o => o.status === 'open'),
      closing: () => h.orders.filter(o => ['cancelled', 'expired', 'failed'].includes(o.status) && o.onchain && o.onchain !== '[]'),
      update: (id, patch) => { const o = h.orders.find(x => x.id === id)!; Object.assign(o, Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined))); },
      vaultFor: () => vault,
      notify: async (_c, t) => { notes.push(t); },
      confirmTicks: 1,
    };
    resetArmed();
  });

  it('a spike does not fire a fill; a trigger that holds two checks does', async () => {
    wd.confirmTicks = 2;
    await cmd(h.deps, 'limit', 'buy TEST 0.001 -10%');
    h.setPool(pool(4_000_000n, 1_200_000n)); // spike down
    await runOrderTick(wd);
    expect(h.orders[0]).toMatchObject({ status: 'open', note: 'triggered, confirming on the next check' });
    h.setPool(pool(5_200_000n, 1_000_000n)); // back up
    await runOrderTick(wd);
    expect(h.signer.fillOrder).not.toHaveBeenCalled();
    h.setPool(pool(4_000_000n, 1_200_000n));
    await runOrderTick(wd);
    await runOrderTick(wd);
    expect(h.orders[0].status).toBe('filled');
    expect(h.orders[0].onchain).toBe('[]');
  });

  it('fills a dip order once the price drops to it, and leaves the rest open', async () => {
    await cmd(h.deps, 'dip', 'TEST 0.001 10,50');
    expect((await runOrderTick(wd)).filled).toBe(0);
    h.setPool(pool(4_500_000n, 1_100_000n)); // ~4.09: below -10% (4.68), above -50%
    expect((await runOrderTick(wd)).filled).toBe(1);
    expect(h.orders.map(o => o.status)).toEqual(['filled', 'open']);
    expect(notes[0]).toContain('Limit buy #1 filled');
    expect(h.signer.trade).not.toHaveBeenCalled(); // on-chain fills, never spot trades
  });

  it('waits while the pools have not reached the order price, then fills', async () => {
    h.signer.fillOrder.mockResolvedValueOnce({ ok: false, code: 'not_reached', message: 'x' } as never);
    await cmd(h.deps, 'limit', 'sell TEST 25% +10%');
    h.setPool(pool(6_000_000n, 900_000n));
    await runOrderTick(wd);
    expect(h.orders[0]).toMatchObject({ status: 'open', note: 'triggered, waiting for the pools to reach the price' });
    await runOrderTick(wd);
    expect(h.orders[0].status).toBe('filled');
  });

  it('an order filled by someone else (coin gone) closes as filled', async () => {
    h.signer.fillOrder.mockResolvedValueOnce({ ok: false, code: 'gone', message: 'x' } as never);
    await cmd(h.deps, 'limit', 'buy TEST 0.001 -10%');
    h.setPool(pool(4_000_000n, 1_200_000n));
    await runOrderTick(wd);
    expect(h.orders[0]).toMatchObject({ status: 'filled', onchain: '[]' });
  });

  it('cancelled and expired orders send their coins back to the wallet', async () => {
    await cmd(h.deps, 'limit', 'buy TEST 0.001 -10%');
    await cmd(h.deps, 'limit', 'buy TEST 0.001 -20%');
    await cmd(h.deps, 'cancel', '1');
    h.orders[1].expires_at = new Date(Date.now() - 1000).toISOString();
    await runOrderTick(wd); // expires #2, then returns both orders' coins
    expect(h.orders.map(o => o.status)).toEqual(['cancelled', 'expired']);
    expect(h.signer.cancelOrder).toHaveBeenCalledTimes(2);
    expect(h.orders.map(o => o.onchain)).toEqual(['[]', '[]']);
  });

  it('a failed return keeps the coin for the next try', async () => {
    h.signer.cancelOrder.mockResolvedValueOnce({ ok: false, code: 'signer_unreachable', message: 'x' });
    await cmd(h.deps, 'limit', 'buy TEST 0.001 -10%');
    await cmd(h.deps, 'cancel', '1');
    await runOrderTick(wd);
    expect(JSON.parse(h.orders[0].onchain!)).toHaveLength(1);
    await runOrderTick(wd);
    expect(h.orders[0].onchain).toBe('[]');
  });

  it('retires stop-losses and pre-on-chain trading orders, telling the user (nothing traded)', async () => {
    const base = { user_id: 1, chat_id: 1, category: TEST, ref_price: 5.2, slippage_bps: 200, expires_at: new Date(Date.now() + 86_400_000).toISOString() };
    h.deps.orders.create({ ...base, side: 'sell', amount: '5000', trigger_price: 4, direction: 'below', kind: 'stop' });
    h.deps.orders.create({ ...base, side: 'buy', amount: '500000', trigger_price: 4.6, direction: 'below', kind: 'dip' });
    await runOrderTick(wd);
    expect(h.orders.map(o => [o.status, o.note])).toEqual([['cancelled', 'retired'], ['cancelled', 'retired']]);
    expect(notes[0]).toContain('stop-loss orders are no longer offered');
    expect(notes[1]).toContain('place it again');
    expect(h.signer.trade).not.toHaveBeenCalled();
  });

  it('a price alert messages the user and never trades', async () => {
    h.deps.orders.create({ user_id: 1, chat_id: 1, side: 'buy', category: TEST, amount: '0', trigger_price: 6, direction: 'above', ref_price: 5.2, slippage_bps: 200, kind: 'alert', expires_at: new Date(Date.now() + 86_400_000).toISOString() });
    h.setPool(pool(6_000_000n, 900_000n));
    await runOrderTick(wd);
    expect(h.signer.fillOrder).not.toHaveBeenCalled();
    expect(h.orders[0].status).toBe('filled');
    expect(notes[0]).toContain('🔔 Alert #1 hit');
  });

  it('the fill notice is short: what came in, the average price, total fees, a linked transaction', () => {
    const o = { num: 3, kind: 'tp', side: 'sell', amount: '5000' } as TelegramOrderRow;
    const r = { ok: true as const, txid: 'ab'.repeat(32), side: 'sell' as const, category: TEST, tokens: '1658162', sats: '260266', minerFee: '630', vaultSatsDelta: '259034', priceBefore: 0.1479, priceAfter: 0.1503, platformFee: '2602', venues: ['Cauldron'] };
    const t = orderFilledText(o, r, 'MINTY', 2);
    expect(t).toContain('✅ <b>Take-profit #3 filled</b>');
    expect(t).toContain('Sold 16,581.62 <b>MINTY</b> → +0.00259034');
    expect(t).toContain('Price 15.6961 sats'); // 260,266 sats / 16,581.62 MINTY
    expect(t).toContain('fees 3,232 sats'); // Minty 2,602 + network 630
    expect(t).toContain(`<a href="https://chipnet.chaingraph.cash/tx/${'ab'.repeat(32)}">View transaction</a>`);
    expect(t.split('\n')).toHaveLength(4);
    // In the user's display currency (here USD at $500/BCH).
    const usd = orderFilledText(o, r, 'MINTY', 2, makeMoney('USD', 500, { testnet: false }));
    expect(usd).toMatch(/Price \$0\.0₄\d+ · fees/);
    expect(usd).toMatch(/0\.00259034 t?BCH \(≈ \$1\.30\)/);
    const buy = orderFilledText({ num: 5, kind: 'dip', side: 'buy', amount: '500000' } as TelegramOrderRow, { ...r, side: 'buy', tokens: '3329365', sats: '490099', platformFee: '4900', minerFee: '669' }, 'MINTY', 2);
    expect(buy).toContain('✅ <b>Limit buy #5 filled</b>\n+33,293.65 <b>MINTY</b> for 0.005');
    expect(buy).toContain('fees 5,569 sats');
    expect(orderFilledText(o, r, '<b>x</b>', 2)).toContain('&lt;b&gt;x&lt;/b&gt;'); // token names are escaped
  });

  it('one fill per wallet per tick', async () => {
    await cmd(h.deps, 'dip', 'TEST 0.001 5,10');
    h.setPool(pool(4_000_000n, 1_200_000n)); // both triggered
    expect((await runOrderTick(wd)).filled).toBe(1);
    expect((await runOrderTick(wd)).filled).toBe(1);
  });
});

describe('signer policy', () => {
  const policy: SignerPolicy = { tradingPubkeyHex: TRADING_PUB, allowlists: [ALLOW, [TEST]], maxBuySats: 1_000_000n, maxTradesPerVaultPerDay: 2 };
  const req = (over: Partial<TradeRequest> = {}): TradeRequest => ({ vault: vault.json, side: 'buy', category: TEST, amount: '100000', minOut: '1', ...over });

  it('accepts a good request', () => {
    expect(checkTradeRequest(req(), policy, new DailyCounter()).ok).toBe(true);
  });
  it('refuses a vault of another trading key', () => {
    const other = paramsToJson({ ...params, tradingKey: hexToBin('03' + '22'.repeat(32)) });
    expect(checkTradeRequest(req({ vault: other }), policy, new DailyCounter())).toMatchObject({ code: 'not_my_vault' });
  });
  it('an older vault trades its own list version (proofs from that list), not newer tokens', () => {
    const old = paramsToJson({ ...params, allowlistRoot: allowlistRoot([TEST]) });
    expect(checkTradeRequest(req({ vault: old }), policy, new DailyCounter())).toMatchObject({ ok: true, allowlist: [TEST] });
    expect(checkTradeRequest(req({ vault: old, category: BIG }), policy, new DailyCounter())).toMatchObject({ code: 'not_allowed' });
    const unknown = paramsToJson({ ...params, allowlistRoot: allowlistRoot([BIG]) });
    expect(checkTradeRequest(req({ vault: unknown }), policy, new DailyCounter())).toMatchObject({ code: 'allowlist_mismatch' });
    expect(checkTradeRequest(req({ category: 'cc'.repeat(32) }), policy, new DailyCounter())).toMatchObject({ code: 'not_allowed' });
  });
  it('refuses oversize buys, bad amounts, and the daily limit', () => {
    expect(checkTradeRequest(req({ amount: '2000000' }), policy, new DailyCounter())).toMatchObject({ code: 'too_large' });
    expect(checkTradeRequest(req({ amount: '-5' }), policy, new DailyCounter())).toMatchObject({ code: 'bad_request' });
    expect(checkTradeRequest(req({ side: 'buy', amountKind: 'bps' }), policy, new DailyCounter())).toMatchObject({ code: 'bad_request' });
    const d = new DailyCounter(); d.add('v'); d.add('v');
    expect(checkTradeRequest(req(), policy, d, 'v')).toMatchObject({ code: 'daily_limit' });
  });
});

describe('% sells over several coins (bot quote == signer plan)', () => {
  it('fills from the largest coin first, within the per-coin cap', () => {
    expect(sellSizes([30_698n, 85_161n, 101_932n, 5_205n], 233n)).toEqual([0n, 0n, 5_195n, 0n]);
    expect(sellSizes([10n, 30n, 20n], 10_000n)).toEqual([10n, 30n, 20n]); // 100% sells every coin
    expect(sellSizes([100n, 100n], 5_000n, 4_000n)).toEqual([40n, 40n]); // vault cap 40% per coin: 100 -> 40 + 40 (rest left)
    expect(sellSizes([], 5_000n)).toEqual([]);
    // 2026-11-20 chipnet case: 46.12% of [.., 79,023, 143,153] = 143,166 -> 143,153 + a 13-token sliver on a 2nd coin.
    // The sliver (<1% of the order) is dropped: one tx, 13 tokens less, no extra ~1,600-sat miner fee.
    const w4 = [30_698n, 5_205n, 5_204n, 35_788n, 5_204n, 79_023n, 6_147n, 143_153n]; // W4's real TEST coins
    expect(sellSizes(w4, 4_612n).filter(x => x > 0n)).toEqual([143_153n]);
    // A real second leg (>=1% of the order) is kept, and a 100% sell always takes every coin.
    expect(sellSizes([100_000n, 50_000n], 8_000n)).toEqual([100_000n, 20_000n]);
    expect(sellSizes([100_000n, 5n], 10_000n)).toEqual([100_000n, 5n]);
    // Many small coins, each under 1% of the order: still sold (only a final remainder <1% may be skipped).
    const many = [50_000n, ...Array.from({ length: 60 }, () => 900n)];
    const total = many.reduce((a, b) => a + b, 0n);
    const sold = sellSizes(many, 9_900n).reduce((a, b) => a + b, 0n);
    expect(sold * 100n >= ((total * 9_900n) / 10_000n) * 99n).toBe(true); // >= 99% of what was asked
  });

  it('a small sell across 4 coins passes the signer floor (regression: 2026-11-19 Railway test)', () => {
    const pools = [pool(10_054_868n, 525_009n), { ...pool(1_021_060n, 55_009n), utxo: { ...pool(1_021_060n, 55_009n).utxo, txid: '01'.repeat(32) } }];
    const coins = [30_698n, 85_161n, 101_932n, 5_205n];
    const sq = sellQuote(pools, coins, 233n)!;
    expect(sq.txs).toBe(1);
    const minOut = (sq.out * 9_800n) / 10_000n; // 2% slippage
    const signerPlan = planOrder(pools, 'sell', sellSizes(coins, 233n).filter(x => x > 0n))!;
    expect(signerPlan.expected).toBeGreaterThanOrEqual(minOut);
    // The old split (2.33% of EVERY coin, a miner fee each) could not meet the old one-fee quote's floor.
    const oldPlan = planOrder(pools, 'sell', coins.map(c => (c * 233n) / 10_000n))!;
    expect(oldPlan.expected).toBeLessThan((quote(pools, 'sell', sq.tokens).out * 9_800n) / 10_000n);
  });

  it('/sell quotes the signer plan, so /confirm sends a floor the signer can meet', async () => {
    const coins = [30_000n, 80_000n, 100_000n, 5_000n];
    const { deps, signer } = makeDeps({ vaultCoins: async () => coins.map((a, i) => ({ txid: String(i + 1).padStart(2, '0').repeat(32), vout: 0, satoshis: 1_000n, confirmations: 1, token: { category: TEST, amount: a } })) });
    expect(await cmd(deps, 'sell', 'TEST 2.33%')).toContain('Send /confirm');
    await cmd(deps, 'confirm');
    const req = signer.trade.mock.calls[0][0];
    const plan = planOrder([pool(5_200_000n, 1_000_000n)], 'sell', sellSizes(coins, BigInt(req.amount)).filter(x => x > 0n))!;
    expect(plan.expected).toBeGreaterThanOrEqual(BigInt(req.minOut));
  });

  it('refuses a sell too small to cover the network fee', async () => {
    const { deps, signer } = makeDeps({ vaultCoins: async () => [{ txid: '11'.repeat(32), vout: 0, satoshis: 1_000n, confirmations: 1, token: { category: TEST, amount: 300n } }] });
    expect(await cmd(deps, 'sell', 'TEST 50%')).toContain('would not cover the network fee');
    expect(signer.trade).not.toHaveBeenCalled();
  });
});
