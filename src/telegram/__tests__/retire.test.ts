// Rule 5 migration: a wallet record from an older contract version can't be
// read by this code. It is retired (archived, its open orders closed) instead
// of breaking every screen that lists the user's wallets.
import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { hexToBin } from '@bitauth/libauth';
import { paramsToJson } from '../../vault/vendor/wallet.js';
import { allowlistRoot } from '../../vault/vendor/allowlist.js';
import { parseWallet } from '../../vault/wallet-record.js';

process.env.MINTY_DB_PATH = path.join(mkdtempSync(path.join(tmpdir(), 'minty-retire-')), 'test.db');
const db = await import('../../db/index.js');

const U = 3003;
const TEST = '6e250a6e9eabb23216cfebbd93925f82871bfa6273c949f3e4a3d8c1e34c12a6';
const current = JSON.stringify(paramsToJson({
  withdrawLockingBytecode: hexToBin('76a914' + 'cc'.repeat(20) + '88ac'), stateCategory: 'cc'.repeat(32),
  tradingKey: hexToBin('02' + '11'.repeat(32)), allowlistRoot: allowlistRoot([TEST]), allowAnyToken: true,
  maxTradeLossSats: 5_000_000n, maxSellBps: 10_000n, maxWithdrawFee: 2000n,
  maxLossPerWindowSats: 25_000_000n, maxTradesPerWindow: 200n, windowSeconds: 86_400n,
}));
const older = JSON.stringify({ ...JSON.parse(current), contract: 'MintyVault v1.3' });

describe('retiring wallets from an older contract version', () => {
  it('an older record does not parse; the current one does', () => {
    expect(() => parseWallet(JSON.parse(older))).toThrow();
    expect(() => parseWallet(JSON.parse(current))).not.toThrow();
  });

  it('archives the wallet, closes its open orders, keeps their coin record, leaves other wallets alone', () => {
    const old = db.addWallet({ user_id: U, network: 'chipnet', withdraw_address: 'bchtest:qu', vault_address: 'bchtest:p-old', params_json: older, preset: 'default' });
    const coins = JSON.stringify([{ txid: 'ab'.repeat(32), vout: 2 }]);
    db.createTelegramOrder({ user_id: U, chat_id: U, side: 'buy', category: TEST, amount: '1000', trigger_price: 1, direction: 'below', ref_price: 2, slippage_bps: 200, kind: 'limit', expires_at: new Date(Date.now() + 86_400_000).toISOString(), wallet_id: old.id, onchain: coins });
    const fresh = db.addWallet({ user_id: U, network: 'chipnet', withdraw_address: 'bchtest:qu', vault_address: 'bchtest:p-new', params_json: current, preset: 'default' });

    expect(db.retireWallet(U, old.id)).toBe(1);
    expect(db.listWallets(U).map(w => w.id)).toEqual([fresh.id]);
    expect(db.allLiveWallets().some(w => w.id === old.id)).toBe(false);
    const [o] = db.listTelegramOrders(U, 'all');
    expect(o.status).toBe('cancelled');
    expect(o.onchain).toBe(coins); // kept for a keyless refund
    expect(db.activeWallet(U)?.id).toBe(fresh.id);
  });
});

describe('archiving never strands order coins', () => {
  const U2 = 4004;
  const order = (walletId: number | null, onchain = JSON.stringify([{ txid: 'cd'.repeat(32), vout: 2 }])) => ({
    user_id: U2, chat_id: U2, side: 'buy' as const, category: TEST, amount: '1000', trigger_price: 1, direction: 'below' as const, ref_price: 2,
    slippage_bps: 0, kind: 'limit' as const, expires_at: new Date(Date.now() + 86_400_000).toISOString(), wallet_id: walletId, onchain,
  });

  it('refuses while an order holds coins (open or returning), then archives once they are back', () => {
    const w = db.addWallet({ user_id: U2, network: 'chipnet', withdraw_address: 'bchtest:qu', vault_address: 'bchtest:p-a', params_json: current, preset: 'default' });
    const num = db.createTelegramOrder(order(w.id));
    expect(db.walletOrderFunds(U2, w.id)).toEqual({ open: 1, returning: 0 });
    expect(db.archiveWallet(U2, w.id)).toBe(false);
    expect(db.deleteTelegramVault(U2)).toBe(false); // /vault reset takes the same guard
    db.cancelTelegramOrders(U2, num);
    expect(db.walletOrderFunds(U2, w.id)).toEqual({ open: 0, returning: 1 });
    expect(db.archiveWallet(U2, w.id)).toBe(false);
    const id = db.listTelegramOrders(U2, 'all')[0].id;
    db.updateTelegramOrder(id, { onchain: '[]' });
    expect(db.archiveWallet(U2, w.id)).toBe(true);
  });

  it('an order with no wallet id (older text commands) blocks every wallet', () => {
    const w = db.addWallet({ user_id: U2, network: 'chipnet', withdraw_address: 'bchtest:qu', vault_address: 'bchtest:p-b', params_json: current, preset: 'default' });
    db.createTelegramOrder(order(null));
    expect(db.archiveWallet(U2, w.id)).toBe(false);
  });

  it('an order placed after its wallet was archived brings the wallet back', () => {
    const w = db.addWallet({ user_id: 5005, network: 'chipnet', withdraw_address: 'bchtest:qu', vault_address: 'bchtest:p-c', params_json: current, preset: 'default' });
    expect(db.archiveWallet(5005, w.id)).toBe(true);
    expect(db.getWallet(5005, w.id)).toBeNull();
    db.createTelegramOrder({ ...order(w.id), user_id: 5005, chat_id: 5005 });
    expect(db.getWallet(5005, w.id)?.id).toBe(w.id);
  });
});
