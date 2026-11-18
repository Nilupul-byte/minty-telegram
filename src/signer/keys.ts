// Per-wallet trading keys. Every new Smart Wallet gets its OWN trading key,
// derived from one master secret and the wallet's state-NFT category:
//
//   key = HMAC-SHA256(master, "minty-wallet-key/v1/" + stateCategory)   (retried with a counter if not a valid scalar)
//
// - Deterministic: the signer recomputes a wallet's key from the chain-visible
//   category; nothing per wallet is stored or backed up (only the master).
// - One-way: a leaked wallet key reveals nothing about the master or any other
//   wallet's key (HMAC is a PRF), so a single leak exposes one wallet only.
// - Unlinkable on-chain: wallets no longer all show the same public key.
//
// The category is the txid of the operator coin that seeds the wallet's
// genesis, so it is known BEFORE the wallet (and its key) is created.
//
// The operator key (SIGNER_TRADING_WIF) only pays for wallet creation; it is
// never any wallet's trading key.
import { createHmac } from 'node:crypto';
import { SignatureTemplate } from 'cashscript';
import { binToHex, encodePrivateKeyWif, hexToBin, secp256k1 } from '@bitauth/libauth';

const LABEL = 'minty-wallet-key/v1/';

export function deriveWalletPrivateKey(master: Uint8Array, stateCategory: string): Uint8Array {
  if (master.length < 32) throw new Error('master secret must be at least 32 bytes');
  if (!/^[0-9a-f]{64}$/.test(stateCategory)) throw new Error('bad state category');
  for (let i = 0; i < 100; i++) {
    const h = createHmac('sha256', master).update(LABEL + stateCategory + (i ? `/${i}` : '')).digest();
    const k = new Uint8Array(h);
    if (secp256k1.validatePrivateKey(k)) return k;
  }
  throw new Error('could not derive a valid key'); // probability ~2^-12800
}

export interface KeyRing {
  /** Public key a NEW wallet with this state category gets. */
  walletPubkey(stateCategory: string): Uint8Array;
  /** The signer for an existing wallet, or null if this signer doesn't control it. */
  signerFor(params: { tradingKey: Uint8Array; stateCategory: string }): SignatureTemplate | null;
  /** True if the wallet's key is the one derived for its category. */
  controls(params: { tradingKey: Uint8Array; stateCategory: string }): boolean;
}

export function makeKeyRing(opts: { masterHex: string; network: 'chipnet' | 'mainnet' }): KeyRing {
  if (!/^[0-9a-f]{64,128}$/i.test(opts.masterHex)) throw new Error('SIGNER_MASTER_SECRET must be 64+ hex chars');
  const master = hexToBin(opts.masterHex);
  const cache = new Map<string, SignatureTemplate>();
  const derived = (cat: string) => {
    let s = cache.get(cat);
    if (!s) {
      const priv = deriveWalletPrivateKey(master, cat);
      s = new SignatureTemplate(encodePrivateKeyWif(priv, opts.network === 'mainnet' ? 'mainnet' : 'testnet'));
      cache.set(cat, s);
    }
    return s;
  };
  const signerFor = (p: { tradingKey: Uint8Array; stateCategory: string }) => {
    const s = derived(p.stateCategory);
    return binToHex(s.getPublicKey()) === binToHex(p.tradingKey) ? s : null;
  };
  return { walletPubkey: cat => derived(cat).getPublicKey(), signerFor, controls: p => signerFor(p) !== null };
}
