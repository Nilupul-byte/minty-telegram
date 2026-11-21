// Bot -> signer. The bot sends a trade intent; the signer decides and signs.
import type { TradeRequest, TradeResult } from '../signer/policy.js';
import type { WalletJson } from './vendor/wallet.js';
import type { GuardrailsJson } from './presets.js';
import type { LedgerEvent } from '../signer/ledger.js';
import type { OrderCloseResult, OrderCoin, OrderPlaceRequest, OrderPlaceResult } from '../signer/orders.js';

export type NewVaultResult = { ok: true; vault: WalletJson; genesisTxid: string } | { ok: false; code: string; message: string };

export interface SignerClient {
  trade(req: TradeRequest): Promise<TradeResult>;
  /** Mints a v1 vault's state NFT (the signer pays) and returns the vault record. */
  newVault?(withdrawLockingBytecodeHex: string, guardrails?: GuardrailsJson): Promise<NewVaultResult>;
  /** Everything the signer recorded (wallets, trades, withdrawals) after `since` (unix ms). */
  ledger?(since?: number): Promise<LedgerEvent[] | null>;
  /** Withdraws an exact amount (BCH sats, or tokens of one category); the rest stays in the wallet. */
  withdraw?(vault: WalletJson, what: { sats: bigint } | { category: string; tokens: bigint }): Promise<WithdrawSomeResult>;
  /** On-chain limit orders: place (funds leave the wallet into order coins), fill (at the order price or better), cancel (back into the wallet). */
  placeOrder?(req: OrderPlaceRequest): Promise<OrderPlaceResult>;
  fillOrder?(vault: WalletJson, order: OrderCoin): Promise<TradeResult>;
  cancelOrder?(vault: WalletJson, order: OrderCoin): Promise<OrderCloseResult>;
}

export type WithdrawSomeResult = { ok: true; txid: string; sentSats: string; sentTokens: string; fee: string } | { ok: false; code: string; message: string };

export function signerFromEnv(env: NodeJS.ProcessEnv = process.env): SignerClient | null {
  const url = env.SIGNER_URL;
  const secret = env.SIGNER_SHARED_SECRET;
  if (!url || !secret) return null;
  const post = async <T>(path: string, body: unknown, fallback: T): Promise<T> => {
    let res: Response;
    try {
      res = await fetch(`${url.replace(/\/$/, '')}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Signer-Secret': secret },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(60_000),
      });
    } catch {
      return fallback;
    }
    if (res.status === 401) return { ok: false, code: 'signer_auth', message: 'signer rejected the bot (secret mismatch)' } as T;
    return (await res.json().catch(() => ({ ok: false, code: 'signer_bad_response', message: 'bad signer response' }))) as T;
  };
  return {
    async ledger(since = 0) {
      try {
        const r = await fetch(`${url.replace(/\/$/, '')}/ledger?since=${since}`, { headers: { 'X-Signer-Secret': secret }, signal: AbortSignal.timeout(15_000) });
        if (!r.ok) return null;
        return ((await r.json()) as { events: LedgerEvent[] }).events;
      } catch { return null; }
    },
    placeOrder: req => post<OrderPlaceResult>('/order/place', req, { ok: false, code: 'signer_unreachable', message: 'the trading signer is offline' }),
    fillOrder: (vault, order) => post<TradeResult>('/order/fill', { vault, order }, { ok: false, code: 'signer_unreachable', message: 'the trading signer is offline' }),
    cancelOrder: (vault, order) => post<OrderCloseResult>('/order/cancel', { vault, order }, { ok: false, code: 'signer_unreachable', message: 'the trading signer is offline' }),
    withdraw: (vault, what) => post<WithdrawSomeResult>('/withdraw', {
      vault, ...('sats' in what ? { sats: what.sats.toString() } : { category: what.category, tokens: what.tokens.toString() }),
    }, { ok: false, code: 'signer_unreachable', message: 'the trading signer is offline' }),
    newVault: (withdrawLockingBytecodeHex, guardrails) => post<NewVaultResult>('/new-vault', { withdrawLockingBytecode: withdrawLockingBytecodeHex, ...(guardrails ? { guardrails } : {}) },
      { ok: false, code: 'signer_unreachable', message: 'the trading signer is offline' }),
    async trade(req) {
      let res: Response;
      try {
        res = await fetch(`${url.replace(/\/$/, '')}/trade`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Signer-Secret': secret },
          body: JSON.stringify(req),
          signal: AbortSignal.timeout(60_000),
        });
      } catch {
        return { ok: false, code: 'signer_unreachable', message: 'the trading signer is offline' };
      }
      if (res.status === 401) return { ok: false, code: 'signer_auth', message: 'signer rejected the bot (secret mismatch)' };
      return (await res.json().catch(() => ({ ok: false, code: 'signer_bad_response', message: 'bad signer response' }))) as TradeResult;
    },
  };
}
