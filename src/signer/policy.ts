// Signer request shape + policy checks (pure, unit-tested). The bot sends a
// trade intent, never a transaction. These checks sit on top of the vault
// covenant's own on-chain caps.
import { allowlistRoot } from '../vault/vendor/allowlist.js';
import { parseWallet, type Wallet, type WalletJson } from '../vault/wallet-record.js';
import { binToHex } from '@bitauth/libauth';

export interface TradeRequest {
  vault: WalletJson;
  side: 'buy' | 'sell';
  /** Token category, display hex. */
  category: string;
  /** buy: sats to spend. sell: token units (amountKind 'units') or basis points of the holding ('bps'). */
  amount: string;
  amountKind?: 'units' | 'bps';
  /** buy: minimum tokens. sell: minimum sats into the vault. */
  minOut: string;
}

export type TradeResult =
  | { ok: true; txid: string; side: 'buy' | 'sell'; category: string; tokens: string; sats: string; minerFee: string; vaultSatsDelta: string; priceBefore: number; priceAfter: number; budgetSpent?: string; budgetTrades?: string; txids?: string[]; protocolFee?: string; platformFee?: string; venues?: string[]; partial?: boolean }
  | { ok: false; code: string; message: string };

export interface SignerPolicy {
  tradingPubkeyHex: string;
  /**
   * Every allowlist version vaults were created with, newest first. A vault's
   * list is fixed at creation (it's in the vault address), so older vaults
   * keep trading their own list; proofs are built from the matching version.
   */
  allowlists: string[][];
  maxBuySats: bigint;
  maxTradesPerVaultPerDay: number;
  /** Per-wallet keys: true if this signer holds the wallet's trading key (legacy or derived). */
  controls?: (params: { tradingKey: Uint8Array; stateCategory: string }) => boolean;
}

/** In-memory trade counter per vault (resets on restart; fine for the chipnet test). */
export class DailyCounter {
  private m = new Map<string, number[]>();
  count(vault: string, now = Date.now()): number {
    const xs = (this.m.get(vault) ?? []).filter(t => now - t < 86_400_000);
    this.m.set(vault, xs);
    return xs.length;
  }
  add(vault: string, now = Date.now()) {
    this.m.set(vault, [...(this.m.get(vault) ?? []), now]);
  }
}

const isInt = (s: unknown) => typeof s === 'string' && /^\d{1,20}$/.test(s);

export function checkTradeRequest(req: TradeRequest, policy: SignerPolicy, daily: DailyCounter, vaultAddress?: string): { ok: true; vault: Wallet; allowlist: string[] } | { ok: false; code: string; message: string } {
  if (!req || (req.side !== 'buy' && req.side !== 'sell')) return { ok: false, code: 'bad_request', message: 'side must be buy or sell' };
  if (typeof req.category !== 'string' || !/^[0-9a-f]{64}$/.test(req.category)) return { ok: false, code: 'bad_request', message: 'bad category' };
  if (!isInt(req.amount) || BigInt(req.amount) <= 0n || !isInt(req.minOut)) return { ok: false, code: 'bad_request', message: 'bad amount' };
  if (req.amountKind && req.amountKind !== 'units' && req.amountKind !== 'bps') return { ok: false, code: 'bad_request', message: 'bad amountKind' };
  if (req.amountKind === 'bps' && (req.side !== 'sell' || BigInt(req.amount) > 10000n)) return { ok: false, code: 'bad_request', message: 'bps only for sells, max 10000' };

  let vault: Wallet;
  try {
    vault = parseWallet(req.vault);
  } catch {
    return { ok: false, code: 'bad_request', message: 'bad vault params' };
  }
  const params = vault.params;
  if (policy.controls ? !policy.controls(params) : binToHex(params.tradingKey) !== policy.tradingPubkeyHex) return { ok: false, code: 'not_my_vault', message: 'vault is not controlled by this trading key' };
  const root = binToHex(params.allowlistRoot);
  const allowlist = params.allowAnyToken ? policy.allowlists[0] : policy.allowlists.find(l => binToHex(allowlistRoot(l)) === root);
  if (!allowlist) return { ok: false, code: 'allowlist_mismatch', message: 'vault allowlist is not one this signer knows' };
  if (!params.allowAnyToken && !allowlist.includes(req.category)) {
    return { ok: false, code: 'not_allowed', message: "token is not on this vault's allowlist" };
  }
  if (req.side === 'buy' && BigInt(req.amount) > policy.maxBuySats) return { ok: false, code: 'too_large', message: `buy is over the signer limit of ${policy.maxBuySats} sats` };
  if (req.side === 'buy' && BigInt(req.amount) > params.maxTradeLossSats) return { ok: false, code: 'too_large', message: `buy is over this wallet's per-trade limit of ${params.maxTradeLossSats} sats` };
  if (vaultAddress && daily.count(vaultAddress) >= policy.maxTradesPerVaultPerDay) return { ok: false, code: 'daily_limit', message: 'daily trade limit for this vault reached' };
  return { ok: true, vault, allowlist };
}

/**
 * The signer's token lists: the current one first (new wallets get it), then
 * every earlier one, so wallets created with an older list keep trading after
 * the list changes. A wallet's list is fixed on-chain (its allowlistRoot);
 * the signer matches it by root. `previous` = SIGNER_ALLOWLIST_PREVIOUS:
 * older lists separated by ';', each comma-separated. Never drop a list that
 * live "Top list" wallets were made with.
 */
export function parseAllowlists(current: string, previous = ''): string[][] {
  const one = (x: string) => x.split(',').map(c => c.trim().toLowerCase()).filter(Boolean);
  const lists = [one(current), ...previous.split(';').map(one).filter(l => l.length > 0)];
  const roots = new Set<string>();
  for (const l of lists) {
    if (l.some(c => !/^[0-9a-f]{64}$/.test(c))) throw new Error('allowlist entries must be 64-hex token categories');
    const r = binToHex(allowlistRoot(l)); // also checks size and duplicates
    if (roots.has(r)) throw new Error('the same allowlist is listed twice');
    roots.add(r);
  }
  return lists;
}

export function policyRoot(list: string[]): string {
  return binToHex(allowlistRoot(list));
}
