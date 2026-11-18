// Append-only ledger of everything the signer does on-chain: wallets created,
// trades, partial withdrawals. One JSON object per line. The signer is the only
// writer and writes right after a broadcast succeeds, so the stats can't be
// inflated by the bot. Read back via GET /ledger (shared secret).
import { appendFileSync, existsSync, readFileSync } from 'node:fs';

export type LedgerEvent =
  | { type: 'wallet'; at: number; wallet: string; stateCategory: string; txid: string; maxTradeLossSats: string; maxLossPerWindowSats: string }
  | {
    type: 'trade'; at: number; wallet: string; side: 'buy' | 'sell'; category: string;
    /** Token units bought/sold. */ tokens: string;
    /** BCH side: buy = sats into the pools, sell = sats paid out by the pools. */ sats: string;
    platformFee: string; protocolFee: string; minerFee: string;
    /** Net BCH change of the wallet (negative for a buy). */ vaultSatsDelta: string;
    txids: string[]; venues: string[];
    /** BCH side per DEX venue ("Cauldron", "Guanaco 0.05%", ...). */
    venueSats?: Record<string, string>;
  }
  | { type: 'withdraw'; at: number; wallet: string; sats: string; category?: string; tokens?: string; txid: string };

export class Ledger {
  constructor(private file: string) {}

  append(e: LedgerEvent) {
    try {
      appendFileSync(this.file, JSON.stringify(e) + '\n');
    } catch (err) {
      console.error('[signer] could not write the ledger:', err); // never fail a trade over stats
    }
  }

  /** Events after `since` (unix ms), oldest first. Skips any torn last line. */
  read(since = 0): LedgerEvent[] {
    if (!existsSync(this.file)) return [];
    const out: LedgerEvent[] = [];
    for (const line of readFileSync(this.file, 'utf-8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line) as LedgerEvent;
        if (e.at > since) out.push(e);
      } catch { /* partial line from a crash mid-write */ }
    }
    return out;
  }
}
