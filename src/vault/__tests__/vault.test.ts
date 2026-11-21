// Vault commands: config safety, address parsing, the command flow, and that
// the vendored contract copy matches the minty-vault repo.
import { describe, it, expect, vi } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeCashAddress, encodeCashAddress } from '@bitauth/libauth';
import { readVaultConfig, parseWithdrawAddress, VaultService } from '../service.js';
import { MAINNET_ACK } from '../../network.js';
import { parseWallet } from '../wallet-record.js';
import { encodeState, paramsToJson, type WalletParams } from '../vendor/wallet.js';
import { allowlistRoot } from '../vendor/allowlist.js';
import { handleVaultCommand, VAULT_TEXT, type VaultOps, type VaultStore } from '../../telegram/vault-commands.js';
import type { TelegramVaultRow } from '../../db/index.js';
import { handleUpdate, TEXT, type HandlerDeps } from '../../telegram/handler.js';
import type { TgMessage } from '../../telegram/types.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const TEST_ADDR = 'bchtest:qr5kkjhgwxn3vgemy2wt8hvqup76qckycsqqnj562x';
const payload = (decodeCashAddress(TEST_ADDR) as { payload: Uint8Array }).payload;
const MAINNET_ADDR = (encodeCashAddress({ prefix: 'bitcoincash', type: 'p2pkh', payload }) as { address: string }).address;
const CATEGORY = '6e250a6e9eabb23216cfebbd93925f82871bfa6273c949f3e4a3d8c1e34c12a6';
const ENV = {
  VAULT_ENABLED: 'true', VAULT_NETWORK: 'chipnet', VAULT_ALLOWLIST: CATEGORY,
};

let seed = 0;
/** A Smart Wallet record like the signer returns, paying out to `lb`. */
function walletFor(lb: Uint8Array): WalletParams {
  return {
    withdrawLockingBytecode: lb, stateCategory: (++seed).toString(16).padStart(2, '0').repeat(32),
    tradingKey: new Uint8Array([0x02, ...new Uint8Array(32).fill(0x11)]), allowlistRoot: allowlistRoot([CATEGORY]),
    allowAnyToken: true, maxTradeLossSats: 5_000_000n, maxSellBps: 10_000n, maxWithdrawFee: 2000n,
    maxLossPerWindowSats: 5_000_000n, maxTradesPerWindow: 100n, windowSeconds: 86_400n,
  };
}

describe('readVaultConfig', () => {
  it('is off unless enabled', () => {
    expect(readVaultConfig({ ...ENV, VAULT_ENABLED: 'false' })).toBeNull();
  });
  it('refuses mainnet without the acknowledgement (draft contract)', () => {
    expect(readVaultConfig({ ...ENV, VAULT_NETWORK: 'mainnet' })).toBeNull();
    expect(readVaultConfig({ ...ENV, VAULT_NETWORK: 'mainnet', MINTY_MAINNET_ACK: 'yes' })).toBeNull();
  });
  it('accepts mainnet with the acknowledgement', () => {
    expect(readVaultConfig({ ...ENV, VAULT_NETWORK: 'mainnet', MINTY_MAINNET_ACK: MAINNET_ACK })).toMatchObject({ network: 'mainnet' });
  });
  it('refuses a bad allowlist', () => {
    expect(readVaultConfig({ ...ENV, VAULT_ALLOWLIST: 'nothex' })).toBeNull();
  });
  it('accepts a full chipnet config', () => {
    expect(readVaultConfig(ENV)).toMatchObject({ network: 'chipnet', allowlist: [CATEGORY] });
  });
});

describe('parseWithdrawAddress', () => {
  it('accepts chipnet addresses, with or without prefix', () => {
    expect(parseWithdrawAddress(TEST_ADDR).ok).toBe(true);
    expect(parseWithdrawAddress(TEST_ADDR.slice('bchtest:'.length)).ok).toBe(true);
  });
  it('flags mainnet and garbage', () => {
    expect(parseWithdrawAddress(MAINNET_ADDR)).toEqual({ ok: false, reason: 'mainnet' });
    expect(parseWithdrawAddress('bchtest:nope')).toEqual({ ok: false, reason: 'invalid' });
  });
  it('on mainnet: accepts bitcoincash (bare too), flags chipnet', () => {
    expect(parseWithdrawAddress(MAINNET_ADDR, 'mainnet').ok).toBe(true);
    expect(parseWithdrawAddress(MAINNET_ADDR.slice('bitcoincash:'.length), 'mainnet').ok).toBe(true);
    expect(parseWithdrawAddress(TEST_ADDR, 'mainnet')).toEqual({ ok: false, reason: 'chipnet' });
    expect(parseWithdrawAddress(TEST_ADDR.slice('bchtest:'.length), 'mainnet')).toEqual({ ok: false, reason: 'invalid' });
  });
});

describe('VaultService.budget (chain clock)', () => {
  it('judges the window on MTP - 1, not wall time, and reports the reset in wall time', async () => {
    const svc = new VaultService(readVaultConfig(ENV)!);
    const p = { ...walletFor(new Uint8Array(25)), maxLossPerWindowSats: 5_000_000n, windowSeconds: 86_400n };
    const wall = Math.floor(Date.now() / 1000);
    const lag = 3_600; // mainnet: MTP ~1 h behind
    const mtp = wall - lag;
    // Window started 24 h + 10 min ago in wall terms: over by wall time, NOT yet by the chain clock.
    const start = BigInt(mtp - 86_400 + 600);
    const commitment = encodeState({ start, spent: 4_000_000n, count: 3n });
    const prov = svc.provider as unknown as Record<string, unknown>;
    prov.getUtxos = async () => [{ txid: '00'.repeat(32), vout: 0, satoshis: 1000n, token: { category: p.stateCategory, amount: 0n, nft: { capability: 'mutable', commitment } } }];
    prov.getBlockHeight = async () => 100;
    prov.performRequest = async (m: string) => {
      if (m !== 'blockchain.block.header') throw new Error(m);
      const h = new Uint8Array(80); new DataView(h.buffer).setUint32(68, mtp, true);
      return Buffer.from(h).toString('hex');
    };
    const b = await svc.budget(parseWallet(paramsToJson(p)));
    expect(b?.sats).toBe(1_000_000n); // still the old window: 1 of 5 left
    expect(b?.trades).toBe(p.maxTradesPerWindow - 3n);
    expect(Number(b!.resetsAt) - wall).toBeGreaterThan(590);   // ~10 min from now, wall time
    expect(Number(b!.resetsAt) - wall).toBeLessThan(620);
  });
});

function setup() {
  const svc = new VaultService(readVaultConfig(ENV)!); // no network use: addresses are pure
  const rows = new Map<number, TelegramVaultRow>();
  const store: VaultStore = {
    get: id => rows.get(id) ?? null,
    create: r => (rows.has(r.user_id) ? false : (rows.set(r.user_id, { ...r, created_at: 'now' }), true)),
  };
  const ops: VaultOps = {
    network: 'chipnet', parseAddress: parseWithdrawAddress,
    newVault: async lb => parseWallet(paramsToJson(walletFor(lb))), addresses: p => svc.addresses(p),
    toJson: p => svc.toJson(p), fromJson: j => svc.fromJson(j),
    balance: vi.fn(async () => ({ utxoCount: 1, sats: 290_000n, tokens: [{ category: CATEGORY, amount: 600n, nft: false }] })),
    previewWithdraw: vi.fn(async () => ({ utxoCount: 1, sats: 290_000n, tokens: [], maxFee: 2000n })),
    withdrawAll: vi.fn(async () => ['ab'.repeat(32)]),
  };
  return { svc, rows, store, ops };
}

describe('vault commands', () => {
  it('asks for an address before anything else', async () => {
    const { ops, store } = setup();
    expect((await handleVaultCommand(ops, store, { userId: 1, command: 'balance', args: '' })).text).toBe(VAULT_TEXT.needVault);
    expect((await handleVaultCommand(ops, store, { userId: 1, command: 'vault', args: '' })).text).toBe(VAULT_TEXT.needVault);
  });

  it('rejects mainnet and invalid addresses', async () => {
    const { ops, store, rows } = setup();
    expect((await handleVaultCommand(ops, store, { userId: 1, command: 'vault', args: MAINNET_ADDR })).text).toBe(VAULT_TEXT.wrongNetworkAddress);
    expect((await handleVaultCommand(ops, store, { userId: 1, command: 'vault', args: 'hello' })).text).toBe(VAULT_TEXT.badAddress);
    expect(rows.size).toBe(0);
  });

  it('creates the vault once, sends vault.json, and never changes the address', async () => {
    const { ops, store, rows, svc } = setup();
    const r = await handleVaultCommand(ops, store, { userId: 1, command: 'vault', args: TEST_ADDR });
    const row = rows.get(1)!;
    expect(row.withdraw_address).toBe(TEST_ADDR);
    expect(r.text).toContain(row.vault_address);
    expect(row.vault_address).toBe(svc.addresses(svc.fromJson(JSON.parse(row.params_json))).address);

    const doc = JSON.parse(r.document!.content);
    expect(doc.vaultAddress).toBe(row.vault_address);
    expect(doc.withdrawLockingBytecode).toBe('76a914' + Buffer.from(payload).toString('hex') + '88ac');

    const other = (encodeCashAddress({ prefix: 'bchtest', type: 'p2pkh', payload: new Uint8Array(20).fill(7) }) as { address: string }).address;
    const again = await handleVaultCommand(ops, store, { userId: 1, command: 'vault', args: other });
    expect(again.text).toContain("didn't change anything");
    expect(rows.get(1)!.withdraw_address).toBe(TEST_ADDR);
  });

  it('a new wallet shows its budget in /limits', async () => {
    const { ops, store, svc } = setup();
    const v1 = parseWallet(paramsToJson(walletFor(new Uint8Array([0x76, 0xa9, 0x14, ...payload, 0x88, 0xac]))));
    ops.newVault = async () => v1;
    ops.budget = async () => ({ sats: 4_000_000n, trades: 97n, resetsAt: 1_800_086_400n });
    const created = await handleVaultCommand(ops, store, { userId: 1, command: 'vault', args: TEST_ADDR });
    expect(created.text).toContain('Trades are instant (0-conf)');
    expect(JSON.parse(created.document!.content).contract).toBe('MintyVault v1.3');
    const limits = await handleVaultCommand(ops, store, { userId: 1, command: 'limits', args: '' });
    expect(limits.text).toContain('Guardrails your Smart Wallet enforces');
    expect(limits.text).toContain('Left now: 4,000,000 sats, 97 trades');
  });

  it('withdraw previews first and only sends on "confirm"', async () => {
    const { ops, store } = setup();
    await handleVaultCommand(ops, store, { userId: 1, command: 'vault', args: TEST_ADDR });
    const preview = await handleVaultCommand(ops, store, { userId: 1, command: 'withdraw', args: '' });
    expect(preview.text).toContain('/withdraw confirm');
    expect(ops.withdrawAll).not.toHaveBeenCalled();
    const sent = await handleVaultCommand(ops, store, { userId: 1, command: 'withdraw', args: 'confirm' });
    expect(ops.withdrawAll).toHaveBeenCalledTimes(1);
    expect(sent.text).toContain('ab'.repeat(32));
  });

  it('buy/sell are not live yet', async () => {
    const { ops, store } = setup();
    expect((await handleVaultCommand(ops, store, { userId: 1, command: 'buy', args: '0.1' })).text).toBe(VAULT_TEXT.tradingNotLive);
  });
});

describe('handler + vault', () => {
  const BOT = { id: 999, username: 'MintyBot' };
  const from = { id: 1, is_bot: false, first_name: 'A' };
  const cmd = (text: string, chat: TgMessage['chat']): TgMessage => ({
    message_id: 1, from, chat, date: 0, text, entities: [{ type: 'bot_command', offset: 0, length: text.split(' ')[0].length }],
  });
  function deps(vault: HandlerDeps['vault']) {
    const sent: string[] = [];
    let id = 0;
    const d: HandlerDeps = {
      bot: BOT, dryRun: false, limits: { userHour: 8, chatHour: 30, chatDay: 150, globalDay: 2000 },
      send: async (_c, t) => { sent.push(t); }, typing: async () => {}, getMemberStatus: async () => 'member',
      generate: vi.fn(async () => 'x'),
      store: {
        markUpdateSeen: () => true, logMessage: () => {}, recentMessages: () => [],
        usage: () => ({ userHour: 0, chatHour: 0, chatDay: 0, globalDay: 0 }),
        isChatEnabled: () => true, setChatEnabled: () => {},
      },
      vault,
    };
    return { d, sent, next: () => ++id };
  }

  it('groups get "DM me", even for /vault@MintyBot', async () => {
    const { ops, store } = setup();
    const { d, sent, next } = deps({ ops, store, sendDocument: vi.fn() });
    await handleUpdate({ update_id: next(), message: cmd('/vault@MintyBot', { id: -5, type: 'group' }) }, d);
    expect(sent).toEqual([TEXT.walletInGroup]);
  });

  it('DM /vault sends the address and the vault.json document', async () => {
    const { ops, store } = setup();
    const sendDocument = vi.fn(async () => {});
    const { d, sent, next } = deps({ ops, store, sendDocument });
    await handleUpdate({ update_id: next(), message: cmd(`/vault ${TEST_ADDR}`, { id: 1, type: 'private' }) }, d);
    expect(sent[0]).toContain('Your vault is ready');
    expect(sendDocument).toHaveBeenCalledWith(1, 'vault.json', expect.any(String), expect.any(String));
  });

  it('a chain error shows a clean message, never the raw error', async () => {
    const { ops, store } = setup();
    ops.balance = async () => { throw new Error('ECONNREFUSED chipnet.imaginary.cash:50004 secret detail'); };
    const { d, sent, next } = deps({ ops, store, sendDocument: vi.fn() });
    await handleUpdate({ update_id: next(), message: cmd(`/vault ${TEST_ADDR}`, { id: 1, type: 'private' }) }, d);
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await handleUpdate({ update_id: next(), message: cmd('/balance', { id: 1, type: 'private' }) }, d);
    spy.mockRestore();
    expect(sent.at(-1)).toBe(VAULT_TEXT.chainError);
  });

  it('a burst of parallel vault requests runs every one, in order', async () => {
    const { ops, store } = setup();
    const order: string[] = [];
    const slow = ops.balance;
    ops.balance = async p => { await new Promise(r => setTimeout(r, 20)); order.push('balance'); return slow(p); };
    const { d, sent, next } = deps({ ops, store, sendDocument: vi.fn(async () => {}) });
    const dm = { id: 1, type: 'private' as const };
    await Promise.all([
      handleUpdate({ update_id: next(), message: cmd('/balance', dm) }, d),
      handleUpdate({ update_id: next(), message: cmd(`/vault ${TEST_ADDR}`, dm) }, d),
      handleUpdate({ update_id: next(), message: cmd('/balance', dm) }, d),
    ]);
    expect(sent[0]).toBe(VAULT_TEXT.needVault);
    expect(sent[1]).toContain('Your vault is ready');
    expect(sent[2]).toContain('Vault balance');
    expect(order).toEqual(['balance']);
  });

  it('a double-tapped /withdraw confirm never runs two sweeps at once', async () => {
    const { ops, store } = setup();
    let running = 0, maxRunning = 0;
    ops.withdrawAll = vi.fn(async () => { running++; maxRunning = Math.max(maxRunning, running); await new Promise(r => setTimeout(r, 20)); running--; return ['cd'.repeat(32)]; });
    const { d, next } = deps({ ops, store, sendDocument: vi.fn(async () => {}) });
    const dm = { id: 1, type: 'private' as const };
    await handleUpdate({ update_id: next(), message: cmd(`/vault ${TEST_ADDR}`, dm) }, d);
    await Promise.all([
      handleUpdate({ update_id: next(), message: cmd('/withdraw confirm', dm) }, d),
      handleUpdate({ update_id: next(), message: cmd('/withdraw confirm', dm) }, d),
    ]);
    expect(maxRunning).toBe(1);
  });

  it('without vault config, DM wallet commands still say "not live yet"', async () => {
    const { d, sent, next } = deps(undefined);
    await handleUpdate({ update_id: next(), message: cmd('/balance', { id: 1, type: 'private' }) }, d);
    expect(sent).toEqual([TEXT.walletNotLive]);
  });
});

describe('vendored contract', () => {
  const vaultRepo = path.join(here, '../../../../minty-vault');
  it.skipIf(!existsSync(vaultRepo))('matches the minty-vault repo (run scripts/sync-vault.sh if not)', () => {
    for (const [mine, theirs] of [
      ['../vendor/MintyVault.json', 'contracts/MintyVault.json'],
      ['../vendor/MintyVaultState.json', 'contracts/MintyVaultState.json'],
      ['../vendor/MintyOrder.json', 'contracts/MintyOrder.json'],
      ['../vendor/pools.ts', 'src/pools.ts'],
      ['../vendor/router.ts', 'src/router.ts'],
      ['../vendor/discovery.ts', 'src/discovery.ts'],
      ['../vendor/allowlist.ts', 'src/allowlist.ts'],
      ['../vendor/wallet.ts', 'src/wallet.ts'],
      ['../vendor/rescue.ts', 'src/rescue.ts'],
      ['../vendor/order.ts', 'src/order.ts'],
    ]) {
      // wallet.ts / rescue.ts import artifacts from ../contracts/ upstream, ./ in the vendor dir.
      const upstream = readFileSync(path.join(vaultRepo, theirs), 'utf-8').replaceAll("'../contracts/", "'./");
      expect(readFileSync(path.join(here, mine), 'utf-8')).toBe(upstream);
    }
  });
});

describe('routing (market)', async () => {
  const { parseExtraPools, quote, describeRoute } = await import('../market.js');
  const { guanacoRedeemScript } = await import('../vendor/pools.js');
  const { bestRoute } = await import('../vendor/router.js');
  const CAT = 'a1'.repeat(32), PKH = '11'.repeat(20);
  let n = 0;
  const utxo = (sats: bigint, tokens: bigint) => ({ txid: (++n).toString(16).padStart(64, '0'), vout: 0, satoshis: sats, token: { category: CAT, amount: tokens } });
  const owner = new Uint8Array(20).fill(0x11);

  it('quotes include Minty\'s fee: a buy routes 1/1.01 of the amount, a sell nets 1% less', async () => {
    const { platformFeeBps, afterFee } = await import('../market.js');
    const p = { ownerPkh: owner, utxo: utxo(10n ** 9n, 10n ** 12n) };
    expect(platformFeeBps({})).toBe(100n);
    expect(() => platformFeeBps({ PLATFORM_FEE_BPS: '900' })).toThrow();
    expect(afterFee(10_100_000n, 100n)).toBe(10_000_000n);
    const withFee = quote(p, 'buy', 10_100_000n, 100n), noFee = quote(p, 'buy', 10_100_000n, 0n);
    expect(withFee.fee).toBe(100_000n);
    expect(withFee.out < noFee.out).toBe(true);
    const s1 = quote(p, 'sell', 10n ** 10n, 100n), s0 = quote(p, 'sell', 10n ** 10n, 0n);
    expect(s0.out - s1.out).toBe(s1.fee);
    expect(quote(p, 'buy', 20_000n, 100n).fee).toBe(0n); // below dust: waived
  });

  it('VAULT_EXTRA_POOLS takes Cauldron entries and Guanaco ones with a fee level', () => {
    expect(parseExtraPools(`${CAT}:${PKH},${CAT}:${PKH}:g2`)).toEqual([{ category: CAT, ownerPkh: PKH }, { category: CAT, ownerPkh: PKH, guanacoLevel: 2 }]);
    expect(() => parseExtraPools(`${CAT}:${PKH}:g9`)).toThrow(/g0..g6/);
    expect(() => parseExtraPools(`${CAT}:${PKH}:cauldron`)).toThrow();
  });

  it('a big order is quoted across Cauldron + Guanaco and the route is named', () => {
    const pools = [
      { ownerPkh: owner, utxo: utxo(10n ** 9n, 10n ** 12n) },
      { ownerPkh: owner, redeemScript: guanacoRedeemScript(owner, 1), utxo: utxo(10n ** 9n, 10n ** 12n) },
    ];
    const q = quote(pools, 'buy', 3n * 10n ** 8n);
    expect(q.legs).toBe(2);
    expect(q.venue).toMatch(/^(Cauldron \d+% \+ Guanaco 0\.05% \d+%|Guanaco 0\.05% \d+% \+ Cauldron \d+%)$/);
    const single = quote(pools[0], 'buy', 3n * 10n ** 8n);
    expect(q.out > single.out).toBe(true);
    expect(describeRoute(bestRoute([pools[0]], 'buy', 1000n)!)).toBe('Cauldron');
  });
});
