// Security tests: IDOR (one user reaching another's wallets/orders through
// forged button data), untrusted callback values, flooding. Uses the REAL
// database layer (a throwaway SQLite file), not lenient fakes, so a missing
// ownership check would actually show up.
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { hexToBin } from '@bitauth/libauth';
import type { UiDeps } from '../ui.js';
import type { TgCallbackQuery } from '../types.js';
import { paramsToJson } from '../../vault/vendor/wallet.js';
import { allowlistRoot } from '../../vault/vendor/allowlist.js';
import { parseWallet } from '../../vault/wallet-record.js';
import { quote } from '../../vault/market.js';

process.env.MINTY_DB_PATH = path.join(mkdtempSync(path.join(tmpdir(), 'minty-sec-')), 'test.db');
const db = await import('../../db/index.js');
const ui = await import('../ui.js');

const A = 1001, B = 2002;
const TEST = '6e250a6e9eabb23216cfebbd93925f82871bfa6273c949f3e4a3d8c1e34c12a6';

function walletJson(seed: string) {
  return JSON.stringify(paramsToJson({
    withdrawLockingBytecode: hexToBin('76a914' + seed.repeat(20) + '88ac'), stateCategory: seed.repeat(32),
    tradingKey: hexToBin('02' + '11'.repeat(32)), allowlistRoot: allowlistRoot([TEST]), allowAnyToken: true,
    maxTradeLossSats: 5_000_000n, maxSellBps: 10_000n, maxWithdrawFee: 2000n,
    maxLossPerWindowSats: 25_000_000n, maxTradesPerWindow: 200n, windowSeconds: 86_400n,
  }));
}

let aWallet: number, bWallet: number;
const sent: Array<{ chat: number; html: string }> = [];
const edits: Array<{ chat: number; html: string }> = [];
const docs: number[] = [];
const withdrawAll = vi.fn(async () => ['ab'.repeat(32)]);
const withdrawSome = vi.fn(async (_v: unknown, _what: unknown) => ({ ok: true as const, txid: 'ef'.repeat(32), sentSats: '100000', sentTokens: '0', fee: '900' }));
const trade = vi.fn(async () => ({ ok: true as const, txid: 'cd'.repeat(32), side: 'buy' as const, category: TEST, tokens: '1', sats: '1', minerFee: '1', vaultSatsDelta: '-1', priceBefore: 1, priceAfter: 1 }));

function deps(): UiDeps {
  const pool = { ownerPkh: new Uint8Array(20), utxo: { txid: '00'.repeat(32), vout: 0, satoshis: 5_000_000n, token: { category: TEST, amount: 1_000_000n } } };
  return {
    network: 'chipnet',
    io: {
      send: async (chat, html) => { sent.push({ chat, html }); return { message_id: 1 }; },
      edit: async (chat, _m, html) => { edits.push({ chat, html }); },
      answer: async () => undefined,
      sendDocument: async chat => { docs.push(chat); },
      remove: async () => undefined,
    },
    wallets: {
      list: db.listWallets, get: db.getWallet, active: db.activeWallet, add: db.addWallet, archive: db.archiveWallet, orderFunds: db.walletOrderFunds,
      settings: db.getUserSettings, updateSettings: db.updateUserSettings,
    },
    vault: {
      parse: j => parseWallet(j), toJson: v => v.json,
      address: v => `bchtest:p-${v.params.stateCategory.slice(0, 6)}`,
      parseAddress: () => ({ ok: false, reason: 'invalid' }),
      balance: async () => ({ utxoCount: 1, sats: 1_000_000n, tokens: [{ category: TEST, amount: 50n, nft: false }] }),
      budget: async () => null,
      withdrawAll,
      withdrawSome,
      pnl: async (addr: string) => ({
        trades: 2, volumeSats: 3_000_000n, realizedSats: addr.includes('aaaaaa') ? 111_000n : 222_000n, unrealizedSats: -10_000n, openValueSats: 500_000n, at: Date.now(),
        tokens: [{ category: TEST, heldTokens: 50n, costSats: 510_000n, valueSats: 500_000n, realizedSats: addr.includes('aaaaaa') ? 111_000n : 222_000n }],
      }),
      create: async () => { throw new Error('not in this test'); },
    },
    trade: {
      tokens: { list: [{ category: TEST, name: 'TEST' }] },
      price: async () => ({ price: 5, pool }),
      quote,
      vaultCoins: async () => [{ txid: '11'.repeat(32), vout: 0, satoshis: 3000n, confirmations: 1, token: { category: TEST, amount: 50n } }],
      signer: { trade },
      orders: { create: db.createTelegramOrder, list: db.listTelegramOrders, cancel: db.cancelTelegramOrders },
    },
  };
}

let qid = 0;
const tap = (user: number, data: string) => ui.handleUiCallback(deps(), {
  id: String(++qid), from: { id: user, is_bot: false, first_name: 'x' }, data,
  message: { message_id: 9, chat: { id: user, type: 'private' }, date: 0 },
} as TgCallbackQuery);

beforeAll(() => {
  aWallet = db.addWallet({ user_id: A, network: 'chipnet', withdraw_address: 'bchtest:qa', vault_address: 'bchtest:p-aaaaaa', params_json: walletJson('aa'), preset: 'default' }).id;
  bWallet = db.addWallet({ user_id: B, network: 'chipnet', withdraw_address: 'bchtest:qb', vault_address: 'bchtest:p-bbbbbb', params_json: walletJson('bb'), preset: 'default' }).id;
});
beforeEach(() => { ui.resetUiSessions(); sent.length = 0; edits.length = 0; docs.length = 0; withdrawAll.mockClear(); withdrawSome.mockClear(); trade.mockClear(); });

describe('IDOR: user B forging ids that belong to user A', () => {
  it('B cannot open A\'s wallet details, deposit address, or rescue file', async () => {
    await tap(B, `w:i:${aWallet}`);
    await tap(B, `d:${aWallet}`);
    await tap(B, `w:f:${aWallet}`);
    const shown = [...sent, ...edits].map(m => m.html).join('\n');
    expect(shown).not.toContain('p-aaaaaa');
    expect(shown).not.toContain('bchtest:qa');
    expect(docs).toHaveLength(0);
  });

  it('B cannot make A\'s wallet active, archive it, or withdraw from it', async () => {
    await tap(B, `w:a:${aWallet}`);
    expect(db.activeWallet(B)!.id).toBe(bWallet);
    await tap(B, `w:z:${aWallet}`);
    expect(db.getWallet(A, aWallet)).not.toBeNull();
    await tap(B, `x:${aWallet}`);
    await tap(B, 'x:go');
    for (const call of withdrawAll.mock.calls as unknown as Array<[{ json: { stateCategory: string } }]>) {
      expect(call[0].json.stateCategory).not.toBe('aa'.repeat(32));
    }
  });

  it('B cannot cancel A\'s orders (button or DB layer)', async () => {
    const id = db.createTelegramOrder({ user_id: A, chat_id: A, wallet_id: aWallet, side: 'buy', category: TEST, amount: '1000', trigger_price: 4, direction: 'below', ref_price: 5, slippage_bps: 200, kind: 'dip', expires_at: new Date(Date.now() + 86_400_000).toISOString() });
    await tap(B, `o:c:${id}`);
    await tap(B, 'o:ca');
    expect(db.listTelegramOrders(A, 'open').map(o => o.num)).toContain(id);
    expect(db.cancelTelegramOrders(B, id)).toBe(0);
  });

  it('order numbers are per user, never reused, and #n only ever means the caller\'s own order', async () => {
    const mk = (u: number) => db.createTelegramOrder({ user_id: u, chat_id: u, wallet_id: u === A ? aWallet : bWallet, side: 'buy', category: TEST, amount: '1000', trigger_price: 4, direction: 'below', ref_price: 5, slippage_bps: 200, kind: 'dip', expires_at: new Date(Date.now() + 86_400_000).toISOString() });
    const a = [mk(A), mk(A)];
    const b1 = mk(B);
    expect(b1).toBe(1); // B's first order is #1, whatever A has
    expect(a[1]).toBe(a[0] + 1);
    // B cancels "#1": only B's own #1 goes, A's orders with any number stay open.
    await tap(B, `o:c:${b1}`);
    expect(db.listTelegramOrders(B, 'open')).toHaveLength(0);
    expect(db.listTelegramOrders(A, 'open').map(o => o.num)).toEqual(expect.arrayContaining(a));
    // Cancelling never frees a number: B's next order is #2, not #1 again.
    expect(mk(B)).toBe(2);
    expect(db.listTelegramOrders(A, 'all').every(o => Number.isInteger(o.num))).toBe(true);
  });

  it('the DB layer scopes every wallet read by user', () => {
    expect(db.getWallet(B, aWallet)).toBeNull();
    expect(db.listWallets(B).map(w => w.id)).toEqual([bWallet]);
  });
});

describe('withdraw an amount', () => {
  const say = (user: number, text: string) => ui.handleUiText(deps(), { message_id: 5, from: { id: user, is_bot: false, first_name: 'x' }, chat: { id: user, type: 'private' }, date: 0, text });

  it('withdraws exactly what was typed, from the user\'s own wallet only', async () => {
    await tap(A, 'x');
    await tap(A, 'x:s');
    await say(A, '0.001');
    expect(withdrawSome).toHaveBeenCalledTimes(1);
    const [v, what] = withdrawSome.mock.calls[0] as unknown as [{ json: { stateCategory: string } }, { sats: bigint }];
    expect(v.json.stateCategory).toBe('aa'.repeat(32));
    expect(what).toEqual({ sats: 100_000n });
  });

  it('a % of a token withdraws that share of what is held; garbage is refused', async () => {
    await tap(A, 'x');
    await tap(A, 'x:t:0');
    await say(A, '50%');
    expect(withdrawSome.mock.calls[0][1]).toEqual({ category: TEST, tokens: 25n }); // half of the 50 held
    withdrawSome.mockClear();
    await tap(A, 'x:t:0');
    await say(A, 'lots');
    await tap(A, 'x:s');
    await say(A, '-3');
    expect(withdrawSome).not.toHaveBeenCalled();
  });

  it('forged token index or B tapping on A\'s wallet id never reaches the signer for A', async () => {
    await tap(B, `x:${aWallet}`); // not B's: falls back to B's own wallet
    await tap(B, 'x:t:99');
    await tap(B, 'x:s');
    await say(B, '0.001');
    for (const call of withdrawSome.mock.calls as unknown as Array<[{ json: { stateCategory: string } }]>) {
      expect(call[0].json.stateCategory).toBe('bb'.repeat(32));
    }
  });
});

describe('PnL in the bot (owner-only)', () => {
  it('shows the active wallet\'s PnL with a per-token line', async () => {
    await tap(A, 'n');
    const html = edits.map(m => m.html).join('\n');
    expect(html).toContain('PnL');
    expect(html).toContain('+0.00101'); // 111,000 - 10,000 sats
    expect(html).toContain('TEST');
  });

  it('B forging A\'s wallet id sees only B\'s own PnL', async () => {
    await tap(B, `n:${aWallet}`);
    const html = edits.map(m => m.html).join('\n');
    expect(html).toContain('+0.00212'); // B's numbers
    expect(html).not.toContain('+0.00101');
  });
});

describe('untrusted callback values', () => {
  it('slippage outside the allowed set is ignored', async () => {
    await tap(B, 'g:s:99999');
    await tap(B, 'g:s:-500');
    expect(db.getUserSettings(B).slippage_bps).toBe(200);
  });

  it('forged sell percentages never reach the signer', async () => {
    await ui.handleUiText(deps(), { message_id: 3, from: { id: B, is_bot: false, first_name: 'x' }, chat: { id: B, type: 'private' }, date: 0, text: TEST });
    for (const bad of ['t:s:abc', 't:s:-5', 't:s:0', 't:s:20000', 't:s:1e9', 't:q:99']) await tap(B, bad);
    expect(trade).not.toHaveBeenCalled();
  });

  it('oversized callback data is refused', async () => {
    await tap(B, 'h:' + 'x'.repeat(100));
    expect(edits).toHaveLength(0);
  });

  it('tap flooding is rate-limited', async () => {
    for (let i = 0; i < 30; i++) await tap(B, 'g');
    expect(edits.length).toBe(15);
  });
});
