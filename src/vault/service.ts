// Smart Wallet access for the bot. Chipnet by default; mainnet only with the
// explicit acknowledgement in src/network.ts (the contract is an unaudited draft).
//
// Nothing in this file holds a private key: balance and budget are reads, and
// withdraw() is keyless (the covenant only lets funds go to the owner's
// address). Wallets are created by the signer (it mints the state NFT).
import type { ElectrumNetworkProvider, Utxo } from 'cashscript';
import { SteadyElectrumProvider } from './electrum.js';
import { medianTimePastOf } from './market.js';
import { cashAddressToLockingBytecode, decodeCashAddress } from '@bitauth/libauth';
import { budgetLeft, buildWithdraw, walletContracts, decodeState } from './vendor/wallet.js';
import { fundContract, parseWallet, type Wallet, type WalletJson } from './wallet-record.js';
import { netInfo, parseNetwork, type Network } from '../network.js';

export interface VaultConfig {
  network: Network;
  allowlist: string[];
  electrumHost?: string;
}

/** Reads VAULT_* env. Returns null (vault commands off) unless fully and safely configured. */
export function readVaultConfig(env: NodeJS.ProcessEnv = process.env): VaultConfig | null {
  if (env.VAULT_ENABLED !== 'true') return null;
  const net = parseNetwork(env.VAULT_NETWORK, env.MINTY_MAINNET_ACK);
  if (!net.ok) {
    console.warn(`[vault] VAULT_NETWORK: ${net.error}. Vault commands off.`);
    return null;
  }
  const allowlist = (env.VAULT_ALLOWLIST ?? '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  if (allowlist.length === 0 || allowlist.some(c => !/^[0-9a-f]{64}$/.test(c))) {
    console.warn('[vault] VAULT_ALLOWLIST must be comma-separated 64-hex token categories. Vault commands off.');
    return null;
  }
  return { network: net.network, allowlist, electrumHost: env.VAULT_ELECTRUM_HOST || undefined };
}

export type AddressCheck = { ok: true; lockingBytecode: Uint8Array } | { ok: false; reason: string };

/**
 * The user's withdrawal address, on this process's network (bchtest: on
 * chipnet, bitcoincash: on mainnet). A bare address gets the network's prefix.
 * reason 'mainnet' / 'chipnet' = a valid address of the OTHER network.
 */
export function parseWithdrawAddress(input: string, network: Network = 'chipnet'): AddressCheck {
  const addr = input.trim();
  const prefix = netInfo(network).prefix;
  const other: Network = network === 'chipnet' ? 'mainnet' : 'chipnet';
  const withPrefix = addr.includes(':') ? addr : `${prefix}:${addr}`;
  const decoded = decodeCashAddress(withPrefix);
  if (typeof decoded === 'string') {
    if (addr.toLowerCase().startsWith(`${netInfo(other).prefix}:`)) return { ok: false, reason: other };
    return { ok: false, reason: 'invalid' };
  }
  if (decoded.prefix !== prefix) return { ok: false, reason: decoded.prefix === netInfo(other).prefix ? other : 'invalid' };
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

  private mtpCache: { at: number; mtp: number } | null = null;

  /** The clock the next trade's locktime will use (MTP - 1), cached 30 s. */
  private async chainNow(): Promise<number> {
    if (!this.mtpCache || Date.now() - this.mtpCache.at > 30_000) this.mtpCache = { at: Date.now(), mtp: await medianTimePastOf(this.provider) };
    return this.mtpCache.mtp - 1;
  }

  /**
   * What's left of the on-chain trading budget right now (reads the state NFT).
   * Judged on the chain clock the contract uses (MTP - 1), not wall time: on
   * mainnet MTP lags ~1 h, so a wall-clock check would show the budget as reset
   * up to an hour before the contract allows it. resetsAt is converted back to
   * an estimated wall time (chain reset time + the current lag).
   */
  async budget(v: Wallet): Promise<{ sats: bigint; trades: bigint; resetsAt: bigint | null } | null> {
    const { state } = walletContracts(v.params, this.provider);
    const st = (await state.getUtxos()).find(u => u.token?.category === v.params.stateCategory && u.token.nft);
    if (!st) return null;
    const wall = Math.floor(Date.now() / 1000);
    const chain = await this.chainNow().catch(() => wall); // node unreachable: wall time, slightly optimistic
    const b = budgetLeft(decodeState(st.token!.nft!.commitment), BigInt(chain), v.params);
    return { ...b, resetsAt: b.resetsAt === null ? null : b.resetsAt + BigInt(Math.max(0, wall - chain)) };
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
