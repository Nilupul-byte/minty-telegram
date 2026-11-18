// A user's Smart Wallet as stored in the DB (params_json) and passed around
// the bot and signer: the parsed parameters plus the original JSON record.
import type { Contract, NetworkProvider } from 'cashscript';
import { cashAddressToLockingBytecode } from '@bitauth/libauth';
import { walletContracts, paramsFromJson, type WalletJson, type WalletParams } from './vendor/wallet.js';

export type { WalletJson };

export interface Wallet { params: WalletParams; json: WalletJson }

/** Throws for anything that isn't a current Smart Wallet record. */
export function parseWallet(json: WalletJson): Wallet {
  return { params: paramsFromJson(json), json };
}

/** The funds contract (where the user's coins sit). */
export function fundContract(w: Wallet, provider: NetworkProvider): Contract {
  return walletContracts(w.params, provider).fund;
}

export function fundLock(w: Wallet, provider: NetworkProvider): Uint8Array {
  const r = cashAddressToLockingBytecode(fundContract(w, provider).address);
  if (typeof r === 'string') throw new Error(r);
  return r.bytecode;
}
