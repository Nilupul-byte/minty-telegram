// Per-wallet trading keys + the signer circuit breaker.
import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { binToHex, hexToBin, secp256k1 } from '@bitauth/libauth';
import { deriveWalletPrivateKey, makeKeyRing } from '../keys.js';
import { CircuitBreaker } from '../breaker.js';
import { checkTradeRequest, DailyCounter, parseAllowlists, type SignerPolicy } from '../policy.js';
import { paramsToJson } from '../../vault/vendor/wallet.js';
import { allowlistRoot } from '../../vault/vendor/allowlist.js';

const MASTER = 'ab'.repeat(32);
const CAT_A = 'a1'.repeat(32), CAT_B = 'b2'.repeat(32);

describe('per-wallet trading keys', () => {
  const ring = makeKeyRing({ masterHex: MASTER, network: 'chipnet' });

  it('each wallet gets its own key, deterministically', () => {
    const a = ring.walletPubkey(CAT_A), b = ring.walletPubkey(CAT_B);
    expect(binToHex(a)).not.toBe(binToHex(b));
    expect(binToHex(a)).toBe(binToHex(makeKeyRing({ masterHex: MASTER, network: 'chipnet' }).walletPubkey(CAT_A)));
  });

  it('a different master gives unrelated keys; a leaked wallet key is not the master or a sibling', () => {
    const other = makeKeyRing({ masterHex: 'cd'.repeat(32), network: 'chipnet' });
    expect(binToHex(other.walletPubkey(CAT_A))).not.toBe(binToHex(ring.walletPubkey(CAT_A)));
    const kA = deriveWalletPrivateKey(hexToBin(MASTER), CAT_A);
    expect(binToHex(kA)).not.toBe(MASTER);
    expect(binToHex(kA)).not.toBe(binToHex(deriveWalletPrivateKey(hexToBin(MASTER), CAT_B)));
    expect(secp256k1.validatePrivateKey(kA)).toBe(true);
  });

  it('signs only for a wallet whose key is the one derived for its own category', () => {
    const mine = { tradingKey: ring.walletPubkey(CAT_A), stateCategory: CAT_A };
    expect(binToHex(ring.signerFor(mine)!.getPublicKey())).toBe(binToHex(mine.tradingKey));
    expect(ring.signerFor({ tradingKey: ring.walletPubkey(CAT_A), stateCategory: CAT_B })).toBeNull();
    // A wallet on the old shared operator key is no longer ours to trade (dev: current version only).
    const operatorPub = secp256k1.derivePublicKeyCompressed(new Uint8Array(32).fill(7)) as Uint8Array;
    expect(ring.controls({ tradingKey: operatorPub, stateCategory: CAT_A })).toBe(false);
    expect(() => makeKeyRing({ masterHex: 'short', network: 'chipnet' })).toThrow();
  });

  it('the signer policy refuses a wallet whose key it does not hold', () => {
    const vault = (tradingKey: Uint8Array, stateCategory: string) => paramsToJson({
      withdrawLockingBytecode: hexToBin('76a914' + '11'.repeat(20) + '88ac'), stateCategory, tradingKey,
      allowlistRoot: allowlistRoot([CAT_A]), allowAnyToken: true, maxTradeLossSats: 5_000_000n, maxSellBps: 10_000n,
      maxWithdrawFee: 4000n, maxLossPerWindowSats: 25_000_000n, maxTradesPerWindow: 200n, windowSeconds: 86_400n,
    });
    const policy: SignerPolicy = { tradingPubkeyHex: '00', allowlists: [[CAT_A]], maxBuySats: 10n ** 9n, maxTradesPerVaultPerDay: 500, controls: p => ring.controls(p) };
    const req = (v: ReturnType<typeof vault>) => checkTradeRequest({ vault: v, side: 'buy', category: CAT_A, amount: '1000', minOut: '1' }, policy, new DailyCounter());
    expect(req(vault(ring.walletPubkey(CAT_B), CAT_B)).ok).toBe(true);
    expect(req(vault(ring.walletPubkey(CAT_B), CAT_A))).toMatchObject({ ok: false, code: 'not_my_vault' });
  });
});

describe('allowlists (current + previous)', () => {
  const ring = makeKeyRing({ masterHex: MASTER, network: 'chipnet' });
  const vault = (list: string[]) => paramsToJson({
    withdrawLockingBytecode: hexToBin('76a914' + '11'.repeat(20) + '88ac'), stateCategory: CAT_B, tradingKey: ring.walletPubkey(CAT_B),
    allowlistRoot: allowlistRoot(list), allowAnyToken: false, maxTradeLossSats: 5_000_000n, maxSellBps: 10_000n,
    maxWithdrawFee: 4000n, maxLossPerWindowSats: 25_000_000n, maxTradesPerWindow: 200n, windowSeconds: 86_400n,
  });
  const check = (lists: string[][], list: string[], category: string) => checkTradeRequest(
    { vault: vault(list), side: 'buy', category, amount: '1000', minOut: '1' },
    { tradingPubkeyHex: '00', allowlists: lists, maxBuySats: 10n ** 9n, maxTradesPerVaultPerDay: 500, controls: p => ring.controls(p) }, new DailyCounter());

  it('a Top-list wallet made with an older list keeps trading when that list is kept as previous', () => {
    const lists = parseAllowlists(`${CAT_B}`, `${CAT_A}`);
    expect(lists).toEqual([[CAT_B], [CAT_A]]);
    expect(check(lists, [CAT_A], CAT_A)).toMatchObject({ ok: true, allowlist: [CAT_A] }); // its own (old) list, for the proof
    expect(check(lists, [CAT_A], CAT_B)).toMatchObject({ ok: false, code: 'not_allowed' }); // still bound to its own list
    expect(check(parseAllowlists(`${CAT_B}`), [CAT_A], CAT_A)).toMatchObject({ ok: false, code: 'allowlist_mismatch' }); // old list dropped
  });
  it('parses several previous lists and refuses bad input', () => {
    expect(parseAllowlists(`${CAT_A}`, ` ${CAT_B} ; ${CAT_A},${CAT_B} ;`)).toHaveLength(3);
    expect(() => parseAllowlists(`${CAT_A}`, `${CAT_A}`)).toThrow(/twice/);
    expect(() => parseAllowlists('nothex')).toThrow(/64-hex/);
    expect(() => parseAllowlists('')).toThrow();
  });
});

describe('circuit breaker', () => {
  const limits = { globalSatsPerHour: 1_000_000n, globalTradesPerHour: 5, walletSatsPerHour: 600_000n };
  const make = (file?: string) => { let t = 1_000_000; const alerts: string[] = []; const b = new CircuitBreaker(limits, { file, now: () => t, alert: x => { alerts.push(x); } }); return { b, alerts, tick: (ms: number) => { t += ms; } }; };

  it('pauses ALL trading when the hourly total would go over, and alerts', () => {
    const { b, alerts } = make();
    for (const w of ['w1', 'w2']) { expect(b.check(w, 400_000n)).toBeNull(); b.record(w, 400_000n); }
    expect(b.check('w3', 300_000n)).toMatchObject({ code: 'paused' });
    expect(b.check('w4', 1n)).toMatchObject({ code: 'paused' }); // stays paused for everyone
    expect(alerts.some(a => a.includes('PAUSED'))).toBe(true);
  });

  it('caps one wallet per hour without pausing everyone', () => {
    const { b, alerts } = make();
    b.record('w1', 500_000n);
    expect(b.check('w1', 200_000n)).toMatchObject({ code: 'wallet_rate' });
    expect(b.check('w2', 200_000n)).toBeNull();
    expect(alerts.some(a => a.includes('hourly limit'))).toBe(true);
  });

  it('caps the number of trades per hour; the window rolls', () => {
    const { b, tick } = make();
    for (let i = 0; i < 5; i++) { expect(b.check(`w${i}`, 1n)).toBeNull(); b.record(`w${i}`, 1n); }
    tick(3_600_001);
    expect(b.check('w9', 1n)).toBeNull(); // an hour later the old trades fall out
  });

  it('stays paused across a restart; only resume() clears it', () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'brk-')), 'b.json');
    const first = make(file);
    first.b.pause('test');
    const again = make(file);
    expect(again.b.check('w1', 1n)).toMatchObject({ code: 'paused' });
    again.b.resume();
    expect(make(file).b.check('w1', 1n)).toBeNull();
  });

  it('the per-wallet limit follows the wallet\'s own daily budget when that is higher', () => {
    const { b } = make();
    b.record('big', 500_000n);
    expect(b.check('big', 200_000n)).toMatchObject({ code: 'wallet_rate' });  // default 600k
    expect(b.check('big', 200_000n, 900_000n)).toBeNull();                    // user chose 900k/day
    expect(b.walletLimit(100n)).toBe(600_000n);                               // never below the default
  });

  it('a failing alert never breaks the check', () => {
    const b = new CircuitBreaker(limits, { alert: vi.fn(() => { throw new Error('telegram down'); }) });
    b.record('w1', 999_999n);
    expect(b.check('w2', 10n)).toMatchObject({ code: 'paused' });
  });
});
