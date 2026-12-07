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
