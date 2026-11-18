// Smart Wallet guardrails: the on-chain limits a wallet (MintyVault v1) is
// created with. They are constructor values, fixed for the wallet's life.
// Shared by the bot (setup screens) and the signer (which validates them
// against its own bounds before minting).
//
// What they bound: if Minty's trading key were ever stolen, the most a thief
// could do to one wallet is lose `dailyBudget` of BCH and make `tradesPerDay`
// trades per 24 h. Withdrawals are never limited: anyone can send the funds
// to the owner's address, keylessly.

/** User-facing name for a MintyVault. One place to rename it. */
export const WALLET_NOUN = 'Smart Wallet';

export interface Guardrails {
  allowAnyToken: boolean;
  /** Max BCH a single trade can move out (buy size + fees). */
  maxTradeLossSats: bigint;
  /** Max share of a token holding one trade can sell (10000 = all). */
  maxSellBps: bigint;
  /** Max BCH lost to trading per window. */
  maxLossPerWindowSats: bigint;
  maxTradesPerWindow: bigint;
  windowSeconds: bigint;
}

/** ⚡ Default: convenience first. Any token, full sells, generous budget. (Chipnet placeholder values.) */
export const DEFAULT_GUARDRAILS: Guardrails = {
  allowAnyToken: true,
  maxTradeLossSats: 50_000_000n,      // 0.5 BCH per trade
  maxSellBps: 10_000n,                // sell 100% in one go
  maxLossPerWindowSats: 500_000_000n, // 5 BCH per day
  maxTradesPerWindow: 200n,
  windowSeconds: 86_400n,
};

/** 🛠 Custom: the choices offered as buttons. */
export const CUSTOM_CHOICES = {
  tokens: [false, true] as const, // false = top tokens list, true = any token
  daily: [5_000_000n, 25_000_000n, 100_000_000n, 500_000_000n],
  perTrade: [1_000_000n, 5_000_000n, 10_000_000n, 50_000_000n],
  sell: [2_500n, 5_000n, 10_000n],
  trades: [20n, 100n, 500n],
};

export interface GuardrailBounds {
  maxWindowSats: bigint;
  maxTradesPerWindow: bigint;
}
export const DEFAULT_BOUNDS: GuardrailBounds = { maxWindowSats: 1_000_000_000n, maxTradesPerWindow: 1_000n };

/** Null when valid, else a reason. */
export function validateGuardrails(g: Guardrails, b: GuardrailBounds = DEFAULT_BOUNDS): string | null {
  if (g.maxTradeLossSats < 10_000n) return 'max per trade must be at least 10,000 sats';
  if (g.maxTradeLossSats > g.maxLossPerWindowSats) return 'max per trade cannot exceed the daily budget';
  if (g.maxLossPerWindowSats > b.maxWindowSats) return `daily budget is over the limit of ${b.maxWindowSats} sats`;
  if (g.maxTradesPerWindow < 1n || g.maxTradesPerWindow > b.maxTradesPerWindow) return `trades per day must be 1..${b.maxTradesPerWindow}`;
  if (g.maxTradesPerWindow > 65_535n) return 'trades per day too large';
  if (g.maxSellBps < 100n || g.maxSellBps > 10_000n) return 'max sell must be 1%..100%';
  if (g.windowSeconds < 3_600n || g.windowSeconds > 7n * 86_400n) return 'window must be 1 hour..7 days';
  return null;
}

export type GuardrailsJson = { [K in keyof Guardrails]: Guardrails[K] extends bigint ? string : Guardrails[K] };

export function guardrailsToJson(g: Guardrails): GuardrailsJson {
  return {
    allowAnyToken: g.allowAnyToken,
    maxTradeLossSats: g.maxTradeLossSats.toString(),
    maxSellBps: g.maxSellBps.toString(),
    maxLossPerWindowSats: g.maxLossPerWindowSats.toString(),
    maxTradesPerWindow: g.maxTradesPerWindow.toString(),
    windowSeconds: g.windowSeconds.toString(),
  };
}

export function guardrailsFromJson(j: GuardrailsJson): Guardrails {
  const int = (s: string) => { if (!/^\d{1,18}$/.test(s)) throw new Error('bad guardrail value'); return BigInt(s); };
  return {
    allowAnyToken: j.allowAnyToken === true,
    maxTradeLossSats: int(j.maxTradeLossSats),
    maxSellBps: int(j.maxSellBps),
    maxLossPerWindowSats: int(j.maxLossPerWindowSats),
    maxTradesPerWindow: int(j.maxTradesPerWindow),
    windowSeconds: int(j.windowSeconds),
  };
}
