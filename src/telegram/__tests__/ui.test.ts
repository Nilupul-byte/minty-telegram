// Button UI: flows driven through handleUiCallback / handleUiText / handleUiCommand
// with in-memory wallets, a fake Telegram, fake chain and fake signer.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { hexToBin } from '@bitauth/libauth';
import { handleUiCallback, handleUiCommand, handleUiText, resetUiSessions, type UiDeps } from '../ui.js';
import { quote } from '../../vault/market.js';
import { allowlistRoot } from '../../vault/vendor/allowlist.js';
import { paramsToJson, type WalletParams } from '../../vault/vendor/wallet.js';
import { parseWallet, type Wallet } from '../../vault/wallet-record.js';
import { DEFAULT_GUARDRAILS, type Guardrails } from '../../vault/presets.js';
import type { TelegramOrderRow, TelegramUserSettings, TelegramWalletRow } from '../../db/index.js';
import type { TgCallbackQuery, TgMessage } from '../types.js';
import type { TradeRequest } from '../../signer/policy.js';
import type { Pool } from '../../vault/vendor/pools.js';
import { MAINNET_ACK } from '../../network.js';
import { parseWithdrawAddress } from '../../vault/service.js';

const TEST = '6e250a6e9eabb23216cfebbd93925f82871bfa6273c949f3e4a3d8c1e34c12a6';
const ADDR = 'bchtest:qr5kkjhgwxn3vgemy2wt8hvqup76qckycsqqnj562x';
const USER = 7;

function v1(g: Guardrails, seed: string): Wallet {
  const p: WalletParams = {
    withdrawLockingBytecode: hexToBin('76a914' + '00'.repeat(20) + '88ac'), stateCategory: seed.repeat(32),
    tradingKey: hexToBin('02' + '11'.repeat(32)), allowlistRoot: allowlistRoot([TEST]), maxWithdrawFee: 2000n,
    allowAnyToken: g.allowAnyToken, maxTradeLossSats: g.maxTradeLossSats, maxSellBps: g.maxSellBps,
    maxLossPerWindowSats: g.maxLossPerWindowSats, maxTradesPerWindow: g.maxTradesPerWindow, windowSeconds: g.windowSeconds,
  };
  return parseWallet(paramsToJson(p));
}

function world() {
  const wallets: TelegramWalletRow[] = [];
  let settings: TelegramUserSettings = { user_id: USER, active_wallet_id: null, slippage_bps: 200, sell_slippage_bps: 200, withdraw_address: null, currency: 'BCH' };
  const orders: TelegramOrderRow[] = [];
  const sent: Array<{ html: string; keyboard?: unknown; forceReply?: unknown }> = [];
  const edits: Array<{ html: string; keyboard?: Array<Array<{ text: string; callback_data?: string }>> }> = [];
  const answers: Array<string | undefined> = [];
  const docs: string[] = [];
  const removed: number[] = [];
  let mid = 100;
  const pool: Pool = { ownerPkh: new Uint8Array(20), utxo: { txid: '00'.repeat(32), vout: 0, satoshis: 5_000_000n, token: { category: TEST, amount: 1_000_000n } } };
  const created: Guardrails[] = [];
  const trades: TradeRequest[] = [];
  const balances = new Map<string, { sats: bigint; tokens: Array<{ category: string; amount: bigint; nft: boolean }> }>();
  let coinN = 0;
  const signer = {
    placeOrder: vi.fn(async (req: { side: 'buy' | 'sell'; category: string; amount: string; minOut: string }) => ({
      ok: true as const, platformFee: '0', minerFee: '500', budgetSpent: '0', budgetTrades: '1',
      orders: [{ side: req.side, category: req.category, minOut: req.minOut, minCoinSats: '3000', maxFee: '1000', refundDelay: '144', txid: (++coinN).toString(16).padStart(64, '0'), vout: 2, satoshis: '2000' }],
    })),
    trade: vi.fn(async (req: TradeRequest) => {
      trades.push(req);
      return { ok: true as const, txid: 'ab'.repeat(32), side: req.side, category: req.category, tokens: '1000', sats: '100000', minerFee: '1400', vaultSatsDelta: '-1', priceBefore: 5, priceAfter: 5.1, budgetSpent: '101400', budgetTrades: '1' };
    }),
  };
  const withdrawAll = vi.fn(async () => ['cd'.repeat(32)]);
  const d: UiDeps = {
    network: 'chipnet',
    io: {
      send: async (_c, html, o) => { sent.push({ html, ...o }); return { message_id: ++mid }; },
      edit: async (_c, _m, html, o) => { edits.push({ html, keyboard: o?.keyboard as never }); },
      answer: async (_id, text) => { answers.push(text); },
      sendDocument: async (_c, name) => { docs.push(name); },
      remove: async (_c, id) => { removed.push(id); },
    },
    wallets: {
      list: () => wallets.filter(w => !w.archived),
      get: (_u, id) => wallets.find(w => w.id === id && !w.archived) ?? null,
      active: () => wallets.find(w => w.id === settings.active_wallet_id) ?? wallets[0] ?? null,
      add: r => {
        const w = { ...r, id: wallets.length + 1, label: `W${wallets.length + 1}`, archived: 0, created_at: 'now' };
        wallets.push(w);
        settings = { ...settings, active_wallet_id: w.id, withdraw_address: r.withdraw_address };
        return w;
      },
      archive: (_u, id) => { const w = wallets.find(x => x.id === id); if (w) w.archived = 1; return true; },
      orderFunds: (_u, id) => {
        const held = orders.filter(o => (o.wallet_id === id || o.wallet_id == null) && o.onchain && o.onchain !== '[]');
        return { open: held.filter(o => o.status === 'open').length, returning: held.filter(o => o.status !== 'open' && o.status !== 'filled').length };
      },
      settings: () => settings,
      updateSettings: (_u, p) => { settings = { ...settings, ...p }; },
    },
    vault: {
      parse: j => parseWallet(j),
      toJson: v => v.json,
      address: v => `bchtest:p${v.params.stateCategory.slice(0, 10)}`,
      parseAddress: s => (s.startsWith('bchtest:q') ? { ok: true, lockingBytecode: new Uint8Array(25) } : s.startsWith('bitcoincash:') ? { ok: false, reason: 'mainnet' } : { ok: false, reason: 'invalid' }),
      balance: async v => { const b = balances.get(v.params.stateCategory) ?? { sats: 1_000_000n, tokens: [] }; return { utxoCount: 1, ...b }; },
      budget: async () => ({ sats: 20_000_000n, trades: 199n, resetsAt: null }),
      withdrawAll,
      create: async (_lb, g) => { created.push(g); return v1(g, String.fromCharCode(97 + created.length).repeat(2)); },
    },
    trade: {
      tokens: { list: [{ category: TEST, name: 'TEST' }] },
      price: async c => (c === TEST ? { price: 5, pool } : null),
      quote,
      vaultCoins: async v => {
        const b = balances.get(v.params.stateCategory);
        return (b?.tokens ?? []).map(t => ({ txid: '11'.repeat(32), vout: 0, satoshis: 10_000n, confirmations: 0, token: { category: t.category, amount: t.amount } }));
      },
      signer,
      orders: {
        create: o => { const num = orders.filter(x => x.user_id === o.user_id).length + 1; orders.push({ ...o, id: orders.length + 1, num, status: 'open', note: null, txid: null, created_at: '', updated_at: '' }); return num; },
        list: (_u, st) => orders.filter(o => st === 'all' || o.status === st),
        cancel: (_u, num) => { let n = 0; for (const o of orders) if (o.status === 'open' && (num === null || o.num === num)) { o.status = 'cancelled'; n++; } return n; },
      },
    },
  };
  return { d, wallets, orders, sent, edits, answers, docs, removed, created, trades, signer, withdrawAll, balances, settings: () => settings };
}

const dm = { id: USER, type: 'private' as const };
const from = { id: USER, is_bot: false, first_name: 'Alex' };
let qid = 0;
const tap = (d: UiDeps, data: string, chat: TgMessage['chat'] = dm) =>
  handleUiCallback(d, { id: String(++qid), from, data, message: { message_id: 50, chat, date: 0 } } as TgCallbackQuery);
const say = (d: UiDeps, text: string) => handleUiText(d, { message_id: 60, from, chat: dm, date: 0, text });
const cmd = (d: UiDeps, c: string, args = '') => handleUiCommand(d, { message_id: 61, from, chat: dm, date: 0, text: `/${c} ${args}` }, c, args);
const buttons = (e: { keyboard?: Array<Array<{ text: string; callback_data?: string }>> } | undefined) => (e?.keyboard ?? []).flat().map(b => b.text);

beforeEach(() => resetUiSessions());

describe('home and wallet creation', () => {
  it('/start with no wallet offers to create one', async () => {
    const w = world();
    await cmd(w.d, 'start');
    expect(w.sent[0].html).toContain('Smart Wallet');
    expect(w.sent[0].html).toContain('chipnet test');
    expect(w.sent[0].html).toContain('Test coins only');
    expect(JSON.stringify(w.sent[0].keyboard)).toContain('w:n');
  });

  it('on mainnet: BCH labels, a risk note, bitcoincash addresses', async () => {
    vi.stubEnv('VAULT_NETWORK', 'mainnet');
    vi.stubEnv('MINTY_MAINNET_ACK', MAINNET_ACK);
    try {
      const w = world();
      w.d.vault.parseAddress = a => parseWithdrawAddress(a, 'mainnet');
      await cmd(w.d, 'start');
      expect(w.sent[0].html).toContain('Bitcoin Cash');
      expect(w.sent[0].html).toContain('Early release: only deposit what you can afford to lose.');
      expect(w.sent[0].html).not.toMatch(/audit/i); // public text: no audit wording (owner's choice, 2026-11-22)
      expect(w.sent[0].html).not.toMatch(/tBCH|chipnet|Test coins/);
      await tap(w.d, 'w:n');
      await tap(w.d, 'w:nd');
      await tap(w.d, 'w:e');
      expect(JSON.stringify(w.sent.at(-1))).toContain('bitcoincash:...');
      expect(await say(w.d, ADDR)).toBe(true); // a chipnet address is refused on mainnet
      expect(w.sent.at(-2)?.html).toContain("That's a chipnet address");
      expect(w.created).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('⚡ Default: choose, enter address, wallet created with default guardrails + rescue file', async () => {
    const w = world();
    await tap(w.d, 'w:n');
    expect(buttons(w.edits.at(-1))).toEqual(['⚡ Default', '🛠 Custom', '✖ Cancel']);
    await tap(w.d, 'w:nd');
    await tap(w.d, 'w:e');
    expect(w.sent.at(-1)?.forceReply).toBeTruthy();
    expect(await say(w.d, 'bitcoincash:qqq')).toBe(true);
    expect(w.sent.at(-2)?.html).toContain('mainnet');
    await say(w.d, ADDR);
    expect(w.created).toEqual([DEFAULT_GUARDRAILS]);
    expect(w.wallets.map(x => [x.label, x.preset, x.withdraw_address])).toEqual([['W1', 'default', ADDR]]);
    expect(w.docs).toEqual(['W1-rescue.json']);
    // then straight to the main panel, no /start needed
    expect(w.sent.at(-1)?.html).toContain('W1');
    expect(JSON.stringify(w.sent.at(-1)?.keyboard)).toMatch(/🟢 Buy[\s\S]*📥 Deposit/);
  });

  it('a slow or failed rescue-file upload does not break wallet creation', async () => {
    const w = world();
    w.d.io.sendDocument = async () => { throw new Error('Telegram sendDocument failed: TimeoutError'); };
    await tap(w.d, 'w:n');
    await tap(w.d, 'w:nd');
    await tap(w.d, 'w:e');
    expect(await say(w.d, ADDR)).toBe(true);
    expect(w.wallets.map(x => x.label)).toEqual(['W1']);
    expect(w.sent.some(m => m.html.includes('rescue file may not have arrived'))).toBe(true);
    expect(JSON.stringify(w.sent.at(-1)?.keyboard)).toMatch(/🟢 Buy[\s\S]*📥 Deposit/);
  });

  it('🛠 Custom: buttons set each guardrail, an invalid combo blocks Continue, saved address reused', async () => {
    const w = world();
    w.d.wallets.updateSettings(USER, { withdraw_address: ADDR });
    await tap(w.d, 'w:nc');
    await tap(w.d, 'w:c:d:0'); // daily 0.05
    await tap(w.d, 'w:c:p:2'); // per trade 0.1 > daily
    expect(w.edits.at(-1)?.html).toContain('cannot exceed the daily budget');
    expect(buttons(w.edits.at(-1))).toContain('⚠️ Fix the guardrails first');
    await tap(w.d, 'w:c:p:0'); // per trade 0.01
    await tap(w.d, 'w:c:t:1'); // any token
    await tap(w.d, 'w:c:s:2'); // sell 100%
    await tap(w.d, 'w:c:n:0'); // 20 trades
    await tap(w.d, 'w:cc');
    expect(w.edits.at(-1)?.html).toContain(ADDR);
    await tap(w.d, 'w:u');
    expect(w.created[0]).toMatchObject({ maxLossPerWindowSats: 5_000_000n, maxTradeLossSats: 1_000_000n, allowAnyToken: true, maxSellBps: 10_000n, maxTradesPerWindow: 20n });
    expect(w.wallets[0].preset).toBe('custom');
  });
});

describe('archive', () => {
  it('refuses while funds sit in an order (open, or cancelled and not yet returned)', async () => {
    const w = world();
    w.d.wallets.updateSettings(USER, { withdraw_address: ADDR });
    await tap(w.d, 'w:nd');
    await tap(w.d, 'w:u');
    const id = w.wallets[0].id;
    w.d.vault.balance = async () => ({ utxoCount: 0, sats: 0n, tokens: [] });
    const order = { user_id: USER, chat_id: USER, wallet_id: id, side: 'buy' as const, category: TEST, amount: '100000', trigger_price: 1, direction: 'below' as const, ref_price: 2, slippage_bps: 0, kind: 'limit' as const, onchain: '[{"side":"buy","satoshis":"100000"}]', expires_at: new Date(Date.now() + 86_400_000).toISOString() };
    w.d.trade.orders.create(order);
    await tap(w.d, `w:z:${id}`);
    expect(w.wallets[0].archived).toBe(0);
    expect(w.answers.at(-1)).toContain('Cancel its open orders first');
    w.orders[0].status = 'cancelled'; // coins not back yet
    await tap(w.d, `w:z:${id}`);
    expect(w.wallets[0].archived).toBe(0);
    expect(w.answers.at(-1)).toContain('still coming back');
    w.orders[0].onchain = '[]'; // returned by the watcher
    await tap(w.d, `w:z:${id}`);
    expect(w.wallets[0].archived).toBe(1);
  });
});

describe('token dashboard', () => {
  async function withWallet() {
    const w = world();
    w.d.wallets.updateSettings(USER, { withdraw_address: ADDR });
    await tap(w.d, 'w:nd');
    await tap(w.d, 'w:u');
    return w;
  }
  const kb = (m: { keyboard?: unknown } | undefined) => (m?.keyboard ?? []) as Array<Array<{ text: string; callback_data?: string; style?: string }>>;

  it('pasting a token opens the dashboard: card + green one-tap buys + colored nav', async () => {
    const w = await withWallet();
    expect(await say(w.d, TEST)).toBe(true);
    const panel = w.sent.at(-1)!;
    expect(panel.html).toContain('<b>Pool Info</b>');
    expect(panel.html).toContain('<b>Token Info</b>');
    expect(panel.html).toContain('Tax: B <b>0%</b> | S <b>0%</b> | T <b>0%</b>');
    const rows = kb(panel);
    expect(rows[0].map(b => [b.text, b.style])).toEqual([['🟢 0.001', 'success'], ['🟢 0.005', 'success'], ['🟢 0.01', 'success'], ['🟢 X', 'success']]);
    expect(rows.at(-1)!.map(b => [b.text, b.style])).toEqual([['⬅️', 'primary'], ['🔄', 'primary'], ['🗑', 'danger']]);
    expect(rows.flat().some(b => b.text.startsWith('🔴'))).toBe(false); // nothing held, no sell row
  });

  it('a token with decimals shows whole tokens and per-token prices', async () => {
    const w = await withWallet();
    w.d.trade.tokenMeta = async () => ({ decimals: 2, icon: 'https://meta.example.com/i.webp' });
    const stateCategory = JSON.parse(w.wallets[0].params_json).stateCategory as string;
    w.balances.set(stateCategory, { sats: 1_000_000n, tokens: [{ category: TEST, amount: 3_127_653n, nft: false }] });
    await say(w.d, TEST);
    const panel = w.sent.at(-1)!;
    expect(panel.html).toContain('<b>31,276.53</b>');
    expect(panel.html).toContain('Price: <b>500 sats</b>'); // 5 sats per raw unit = 500 per whole token
    expect(panel.html.startsWith('🪙 ')).toBe(true); // no custom emoji for TEST: a plain coin
  });

  it('answering a question deletes it, clearing the grey input hint', async () => {
    const w = await withWallet();
    await say(w.d, TEST);
    await tap(w.d, 't:x');
    const promptId = 100 + w.sent.length; // ids count up with every sent message
    expect(w.sent.at(-1)?.forceReply).toBeTruthy();
    await say(w.d, '0.002');
    expect(w.removed).toContain(promptId);
  });

  it('💱 display currency: Settings picks it, screens show fiat with a mainnet-rate note, orders stay in sats', async () => {
    const w = await withWallet();
    w.d.fiat = { rate: async c => (c === 'USD' ? 200 : c === 'ARS' ? 300_000 : null) };
    await cmd(w.d, 'settings');
    const picker = kb(w.sent.at(-1)).flat().map(b => b.callback_data);
    expect(picker).toEqual(expect.arrayContaining(['g:c:BCH', 'g:c:USD', 'g:c:EUR', 'g:c:ARS', 'g:c:VES']));
    await tap(w.d, 'g:c:XYZ'); // not a listed currency: ignored
    expect(w.settings().currency).toBe('BCH');
    await tap(w.d, 'g:c:USD');
    expect(w.settings().currency).toBe('USD');
    expect(w.edits.at(-1)!.html).toContain('Show prices in: <b>USD</b>');
    await say(w.d, TEST);
    const panel = w.sent.at(-1)!.html;
    // Pool price 5 sats/token at $200/BCH = $0.00001, sats kept alongside.
    expect(panel).toContain('Price: <b>$0.0₄1 (5 sats)</b>');
    expect(panel).toContain('USD at the mainnet BCH rate (1 BCH = $200.00). Test coins have no real value.');
    // A rate outage falls back to BCH and says so, never shows a wrong number.
    await tap(w.d, 'g:c:EUR');
    await say(w.d, TEST);
    expect(w.sent.at(-1)!.html).toContain('Price: <b>5 sats</b>');
    expect(w.sent.at(-1)!.html).toContain('EUR rate unavailable right now, showing BCH.');
  });

  it('a low-impact buy goes through on one tap', async () => {
    const w = await withWallet();
    await say(w.d, TEST);
    await tap(w.d, 't:q:0'); // 0.001 into a 0.05 pool: ~4% impact
    expect(w.trades[0]).toMatchObject({ side: 'buy', amount: '100000' });
  });

  it('one tap buys (high impact needs a second tap): the right amount, buy slippage, then a fresh dashboard', async () => {
    const w = await withWallet();
    await say(w.d, TEST);
    await tap(w.d, 't:q:2'); // 0.01 into a 0.05 pool: ~44% impact
    expect(w.trades).toHaveLength(0);
    expect(w.answers.at(-1)).toMatch(/moves the price .*Tap again/);
    await tap(w.d, 't:q:2');
    const req = w.trades[0];
    expect(req).toMatchObject({ side: 'buy', category: TEST, amount: '1000000' });
    const q = quote({ ownerPkh: new Uint8Array(20), utxo: { txid: '00'.repeat(32), vout: 0, satoshis: 5_000_000n, token: { category: TEST, amount: 1_000_000n } } }, 'buy', 1_000_000n);
    expect(BigInt(req.minOut)).toBe((q.out * 9_800n) / 10_000n);
    expect(w.removed).toContain(50); // the old dashboard
    const i = w.sent.findIndex(m => m.html.includes('Bought'));
    expect(i).toBeGreaterThan(-1);
    expect(w.sent[i + 1].html).toContain('<b>Pool Info</b>');
  });

  it('a holding shows the red sell row; Sell 50% uses the separate sell slippage', async () => {
    const w = await withWallet();
    const st = (JSON.parse(w.wallets[0].params_json) as { stateCategory: string }).stateCategory;
    w.balances.set(st, { sats: 900_000n, tokens: [{ category: TEST, amount: 20_000n, nft: false }] });
    await say(w.d, 'TEST');
    const sellRow = kb(w.sent.at(-1)).find(r => r[0].text.startsWith('🔴'))!;
    expect(sellRow.map(b => b.style)).toEqual(['danger', 'danger', 'danger', 'danger']);
    await tap(w.d, 't:ss'); // sell slippage 2% -> 5%
    expect(w.settings().sell_slippage_bps).toBe(500);
    expect(w.settings().slippage_bps).toBe(200);
    await tap(w.d, 't:s:5000');
    const req = w.trades[0];
    expect(req).toMatchObject({ side: 'sell', amount: '5000', amountKind: 'bps' });
    const q = quote({ ownerPkh: new Uint8Array(20), utxo: { txid: '00'.repeat(32), vout: 0, satoshis: 5_000_000n, token: { category: TEST, amount: 1_000_000n } } }, 'sell', 10_000n);
    expect(BigInt(req.minOut)).toBe((q.out * 9_500n) / 10_000n);
  });

  it('slippage buttons cycle 1 → 2 → 5 → 10 → 1%', async () => {
    const w = await withWallet();
    await say(w.d, TEST);
    for (const want of [500, 1000, 100, 200]) { await tap(w.d, 't:bs'); expect(w.settings().slippage_bps).toBe(want); }
  });

  it('🟢 X: typed amount buys right away', async () => {
    const w = await withWallet();
    await say(w.d, TEST);
    await tap(w.d, 't:x');
    expect(w.sent.at(-1)?.forceReply).toBeTruthy();
    await say(w.d, '0.002');
    expect(w.trades[0]).toMatchObject({ side: 'buy', amount: '200000' });
  });

  it('refuses a buy over the wallet per-trade cap without calling the signer', async () => {
    const w = await withWallet();
    await say(w.d, TEST);
    await tap(w.d, 't:x');
    await say(w.d, '0.6'); // Default cap: 0.5 BCH per trade
    expect(w.signer.trade).not.toHaveBeenCalled();
    expect(w.sent.some(m => m.html.includes('max per trade'))).toBe(true);
  });

  it('💼 W ⇄ switches which wallet trades', async () => {
    const w = await withWallet();
    await tap(w.d, 'w:nd');
    await tap(w.d, 'w:u'); // W2, now active
    await say(w.d, TEST);
    expect(kb(w.sent.at(-1)).flat().map(b => b.text)).toContain('💼 W2 ⇄');
    await tap(w.d, 't:wc');
    expect(w.answers.at(-1)).toBe('Trading from W1');
    await tap(w.d, 't:q:0');
    expect((w.trades[0].vault as { stateCategory: string }).stateCategory).toBe(JSON.parse(w.wallets[0].params_json).stateCategory);
  });

  it('the card shows market, pool and token info from the indexer', async () => {
    const w = await withWallet();
    w.d.trade.tokenInfo = async () => ({ decimals: 0, icon: null, name: 'Test Token', symbol: 'TST', change24hPct: 3.1, change7dPct: -12.6, poolCount: 2, liquiditySats: 5_000_000n, listedAt: Date.now() - 9 * 86_400_000 });
    await say(w.d, TEST);
    const html = w.sent.at(-1)!.html;
    expect(html).toContain('<b>TST</b> | Test Token / <b>tBCH</b>');
    expect(html).toContain('24h <b>+3.1%</b> | 7d <b>-12.6%</b>');
    expect(html).toContain('Liq: <b>0.1 tBCH</b> | 2 pools');
    expect(html).toContain('Listed: <b>9d ago</b>');
    expect(html).toContain('Metadata: <b>BCMR</b> ✅');
  });

  it('warns about missing metadata and thin liquidity; an unindexed pool uses the chain', async () => {
    const w = await withWallet();
    w.d.trade.tokenInfo = async () => ({ decimals: 0, icon: null, name: null, symbol: null, change24hPct: null, change7dPct: null, poolCount: 0, liquiditySats: 0n, listedAt: null });
    await say(w.d, TEST);
    let html = w.sent.at(-1)!.html;
    expect(html).toContain('Liq: <b>0.1 tBCH</b> | on-chain');
    expect(html).toContain('check the id');
    expect(html).not.toContain('24h');
    w.d.trade.tokenInfo = async () => ({ decimals: 0, icon: null, name: null, symbol: null, change24hPct: 0, change7dPct: 0, poolCount: 1, liquiditySats: 100_000n, listedAt: null });
    await tap(w.d, 't:r');
    html = w.edits.at(-1)!.html;
    expect(html).toContain('Thin liquidity');
  });

  it('limit builder: take profit +50%, sell 50%, tied to the wallet; cancel from Orders', async () => {
    const w = await withWallet();
    await say(w.d, TEST);
    await tap(w.d, 'l');
    await tap(w.d, 'l:k:tp');
    await tap(w.d, 'l:g:1');
    await tap(w.d, 'l:s:5000');
    w.balances.set(JSON.parse(w.wallets[0].params_json).stateCategory, { sats: 1_000_000n, tokens: [{ category: TEST, amount: 10_000n, nft: false }] });
    await tap(w.d, 'l:c');
    expect(w.orders[0]).toMatchObject({ side: 'sell', direction: 'above', kind: 'tp', amount: '5000', wallet_id: 1 });
    expect(w.signer.placeOrder).toHaveBeenCalledTimes(1); // placed on-chain before it was recorded
    expect(JSON.parse(w.orders[0].onchain!)).toHaveLength(1);
    await cmd(w.d, 'start');
    expect(w.sent.at(-1)!.html).toContain('🔒 In 1 open order'); // the home panel shows what is locked
    expect(w.orders[0].trigger_price).toBeCloseTo(7.5);
    await tap(w.d, 'o:c:1');
    expect(w.orders[0].status).toBe('cancelled');
  });

  it('🔔 Alert: +25% creates a notify-only order (direction above, amount 0)', async () => {
    const w = await withWallet();
    await say(w.d, TEST);
    await tap(w.d, 'l:k:alert');
    expect(w.edits.at(-1)!.html).toContain('No trade');
    await tap(w.d, 'l:g:2');
    await tap(w.d, 'l:c');
    expect(w.orders[0]).toMatchObject({ kind: 'alert', direction: 'above', amount: '0' });
    expect(w.answers.at(-1)).toContain('Alert #1');
  });

  it('🗑 deletes the dashboard message', async () => {
    const w = await withWallet();
    await say(w.d, TEST);
    await tap(w.d, 'del');
    expect(w.removed).toContain(50);
  });

  it('withdraw: preview then one tap sends everything home', async () => {
    const w = await withWallet();
    await tap(w.d, 'x');
    expect(w.edits.at(-1)?.html).toContain(ADDR);
    await tap(w.d, 'x:go');
    expect(w.withdrawAll).toHaveBeenCalledTimes(1);
  });
});

describe('what the UI leaves alone', () => {
  it('buttons pressed in a group do nothing', async () => {
    const w = world();
    await tap(w.d, 'h', { id: -5, type: 'group' });
    expect(w.edits).toHaveLength(0);
  });
  it('a normal question in a DM goes to Minty, not the UI', async () => {
    const w = world();
    expect(await say(w.d, 'what is cashtokens?')).toBe(false);
  });
  it('text commands with arguments keep their text flow', async () => {
    const w = world();
    expect(await cmd(w.d, 'buy', 'TEST 0.001')).toBe(false);
    expect(await cmd(w.d, 'withdraw', 'confirm')).toBe(false);
  });
});

describe('📊 chart', () => {
  const PANEL = 101; // the token panel's message id in world() (first message sent)
  const tapOn = (d: UiDeps, data: string, messageId: number) =>
    handleUiCallback(d, { id: `c${messageId}${data}`, from, data, message: { message_id: messageId, chat: dm, date: 0 } } as TgCallbackQuery);
  function chartWorld(history: Array<{ t: number; p: number }>) {
    const w = world();
    const photos: Array<{ kind: 'send' | 'edit'; id: number; png: Uint8Array; caption: string; keyboard?: Array<Array<{ text: string; callback_data?: string }>> }> = [];
    w.d.io.sendPhoto = async (_c, png, caption, o) => { photos.push({ kind: 'send', id: 900, png, caption, keyboard: o?.keyboard as never }); return { message_id: 900 }; };
    w.d.io.editPhoto = async (_c, id, png, caption, o) => { photos.push({ kind: 'edit', id, png, caption, keyboard: o?.keyboard as never }); };
    const ranges: string[] = [];
    w.d.trade.priceHistory = async (_c, r) => { ranges.push(r); return history; };
    return { ...w, photos, ranges };
  }

  it('the panel button sends a chart; range buttons redraw it in place; ✕ closes it', async () => {
    const w = chartWorld([{ t: 1, p: 4 }, { t: 2, p: 4.5 }, { t: 3, p: 4.2 }]);
    await say(w.d, TEST);
    expect(buttons(w.sent.at(-1) as never)).toContain('📊 Chart');
    // A stale chart message (not the panel, not the open chart) is refused.
    await tapOn(w.d, 'c:7d', 777);
    expect(w.photos).toHaveLength(0);
    expect(w.answers.at(-1)).toBe('Open the token again to see its chart.');
    await tapOn(w.d, 'c:1d', PANEL);
    const first = w.photos[0];
    expect(first.kind).toBe('send');
    expect([...first.png.slice(1, 4)].map(c => String.fromCharCode(c)).join('')).toBe('PNG');
    // Live pool price (5) closes the line: +25% from 4, high 5, low 4.
    expect(first.caption).toContain('<b>TEST</b> · 24h');
    expect(first.caption).toContain('🟢 +25.0%');
    expect(first.caption).toContain('High 5 sats · Low 4 sats');
    expect(first.keyboard!.flat().map(b => b.text)).toEqual(['• 24h', '7d', '30d', '✕ Close']);
    await tapOn(w.d, 'c:7d', 900);
    expect(w.photos[1]).toMatchObject({ kind: 'edit', id: 900 });
    expect(w.ranges).toEqual(['1d', '7d']);
    await tapOn(w.d, 'c:x', 900);
    expect(w.removed).toContain(900);
  });

  it('no history: a short toast, no picture', async () => {
    const w = chartWorld([]);
    await say(w.d, TEST);
    await tapOn(w.d, 'c:1d', PANEL);
    expect(w.photos).toHaveLength(0);
    expect(w.answers.at(-1)).toBe('No price history for this token yet.');
  });

  it('rejects made-up ranges', async () => {
    const w = chartWorld([{ t: 1, p: 4 }, { t: 2, p: 5 }]);
    await say(w.d, TEST);
    await tapOn(w.d, 'c:999d', PANEL);
    await tapOn(w.d, 'c:__proto__', PANEL);
    expect(w.photos).toHaveLength(0);
  });
});

describe('Buy list', () => {
  it('prices are per whole token (a token with 2 decimals shows 100x the raw price)', async () => {
    const w = world();
    w.d.trade.tokenMeta = async () => ({ decimals: 2, icon: null });
    await tap(w.d, 'b');
    expect(buttons(w.edits.at(-1))).toContain('TEST · 500 sats');
  });
});

describe('pool fees on the panel come from the real pools', () => {
  it('Cauldron only: 0.3%; a cheaper Guanaco pool on the route: its fee and both DEXes', async () => {
    const w = world();
    await say(w.d, TEST);
    let panel = w.sent.at(-1)!.html;
    expect(panel).toContain('DEX: <b>Cauldron V2</b>');
    expect(panel).toContain('Pool fee: <b>0.3%</b>');

    // Add a deep Guanaco 0.01% pool (level 0): the sample buy routes through it.
    const { guanacoRedeemScript } = await import('../../vault/vendor/pools.js');
    const cauldron = (await w.d.trade.price(TEST))!.pool;
    const guanaco: Pool = { ownerPkh: new Uint8Array(20), redeemScript: guanacoRedeemScript(new Uint8Array(20), 0), utxo: { txid: '22'.repeat(32), vout: 0, satoshis: 50_000_000n, token: { category: TEST, amount: 10_000_000n } } };
    w.d.trade.price = async c => (c === TEST ? { price: 5, pool: guanaco, pools: [guanaco, cauldron] } : null);
    await say(w.d, TEST);
    panel = w.sent.at(-1)!.html;
    expect(panel).toContain('DEX: <b>Cauldron V2 + Guanaco</b>');
    expect(panel).toContain('Pool fee: <b>0.01%</b>');
    expect(panel).toContain('+ 0.01%');
  });
});
