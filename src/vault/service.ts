// Smart Wallet access for the bot. Chipnet only for now: the contract is a
// draft (not audited), so a mainnet network is refused here.
//
// Nothing in this file holds a private key: balance and budget are reads, and
// withdraw() is keyless (the covenant only lets funds go to the owner's
// address). Wallets are created by the signer (it mints the state NFT).
import type { ElectrumNetworkProvider, Utxo } from 'cashscript';
import { SteadyElectrumProvider } from './electrum.js';
import { cashAddressToLockingBytecode, decodeCashAddress } from '@bitauth/libauth';
import { budgetLeft, buildWithdraw, walletContracts, decodeState } from './vendor/wallet.js';
import { fundContract, parseWallet, type Wallet, type WalletJson } from './wallet-record.js';

export interface VaultConfig {
  network: 'chipnet';
  allowlist: string[];
  electrumHost?: string;
}

/** Reads VAULT_* env. Returns null (vault commands off) unless fully and safely configured. */
export function readVaultConfig(env: NodeJS.ProcessEnv = process.env): VaultConfig | null {
  if (env.VAULT_ENABLED !== 'true') return null;
  if (env.VAULT_NETWORK !== 'chipnet') {
    console.warn('[vault] VAULT_NETWORK must be "chipnet" (draft contract, mainnet refused). Vault commands off.');
    return null;
  }
  const allowlist = (env.VAULT_ALLOWLIST ?? '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  if (allowlist.length === 0 || allowlist.some(c => !/^[0-9a-f]{64}$/.test(c))) {
    console.warn('[vault] VAULT_ALLOWLIST must be comma-separated 64-hex token categories. Vault commands off.');
    return null;
  }
  return { network: 'chipnet', allowlist, electrumHost: env.VAULT_ELECTRUM_HOST || undefined };
}

export type AddressCheck = { ok: true; lockingBytecode: Uint8Array } | { ok: false; reason: string };

/** The user's withdrawal address. Must be a chipnet address (bchtest:) the user controls. */
export function parseWithdrawAddress(input: string): AddressCheck {
  const addr = input.trim();
  const withPrefix = addr.includes(':') ? addr : `bchtest:${addr}`;
  const decoded = decodeCashAddress(withPrefix);
  if (typeof decoded === 'string') {
    if (addr.toLowerCase().startsWith('bitcoincash:')) return { ok: false, reason: 'mainnet' };
    return { ok: false, reason: 'invalid' };
  }
  if (decoded.prefix !== 'bchtest') return { ok: false, reason: decoded.prefix === 'bitcoincash' ? 'mainnet' : 'invalid' };
  const lb = cashAddressToLockingBytecode(withPrefix);
  if (typeof lb === 'string') return { ok: false, reason: 'invalid' };
  return { ok: true, lockingBytecode: lb.bytecode };
}

export interface VaultBalance {
  utxoCount: number;
  sats: bigint;
  tokens: Array<{ category: string; amount: bigint; nft: boolean }>;
}

export interface WithdrawPreview {
  utxoCount: number;
  sats: bigint;
  tokens: VaultBalance['tokens'];
  /** Upper bound on the total fee (maxWithdrawFee per UTXO); the real fee is usually far lower. */
  maxFee: bigint;
}

export class VaultService {
  readonly provider: ElectrumNetworkProvider;

  constructor(private cfg: VaultConfig) {
    this.provider = new SteadyElectrumProvider(cfg.network, cfg.electrumHost);
  }

  get network() { return this.cfg.network; }

  addresses(v: Wallet): { address: string; tokenAddress: string } {
    const c = fundContract(v, this.provider);
    return { address: c.address, tokenAddress: c.tokenAddress };
  }

  toJson(v: Wallet): WalletJson { return v.json; }
  fromJson(j: WalletJson): Wallet { return parseWallet(j); }

  private async utxos(v: Wallet): Promise<Utxo[]> {
    return fundContract(v, this.provider).getUtxos();
  }

  private static summarize(utxos: Utxo[]): VaultBalance {
    const byCat = new Map<string, { amount: bigint; nft: boolean }>();
    for (const u of utxos) {
      if (!u.token) continue;
      const cur = byCat.get(u.token.category) ?? { amount: 0n, nft: false };
      byCat.set(u.token.category, { amount: cur.amount + u.token.amount, nft: cur.nft || !!u.token.nft });
    }
    return {
      utxoCount: utxos.length,
      sats: utxos.reduce((t, u) => t + u.satoshis, 0n),
      tokens: [...byCat].map(([category, v]) => ({ category, ...v })),
    };
  }

  async balance(v: Wallet): Promise<VaultBalance> {
    return VaultService.summarize(await this.utxos(v));
  }

  async previewWithdraw(v: Wallet): Promise<WithdrawPreview> {
    const utxos = await this.utxos(v);
    const s = VaultService.summarize(utxos);
    return { ...s, maxFee: v.params.maxWithdrawFee * BigInt(utxos.length) };
  }

  /** What's left of the on-chain trading budget right now (reads the state NFT). */
  async budget(v: Wallet): Promise<{ sats: bigint; trades: bigint; resetsAt: bigint | null } | null> {
    const { state } = walletContracts(v.params, this.provider);
    const st = (await state.getUtxos()).find(u => u.token?.category === v.params.stateCategory && u.token.nft);
    if (!st) return null;
    return budgetLeft(decodeState(st.token!.nft!.commitment), BigInt(Math.floor(Date.now() / 1000)), v.params);
  }

  /** Sweeps the whole wallet to the owner's address, 20 inputs per tx. Keyless. Returns txids. */
  async withdrawAll(v: Wallet): Promise<string[]> {
    const utxos = await this.utxos(v);
    const txids: string[] = [];
    for (let i = 0; i < utxos.length; i += 20) {
      const batch = utxos.slice(i, i + 20);
      const tb = buildWithdraw({ provider: this.provider, params: v.params, contracts: walletContracts(v.params, this.provider), utxos: batch });
      txids.push(await this.provider.sendRawTransaction(tb.build()));
    }
    return txids;
  }
}
