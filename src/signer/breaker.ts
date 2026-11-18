// Circuit breaker for the signer. Limits how much a compromised bot (or a
// bug) can push through the signer before a human looks:
//
//   - global: total BCH traded (the BCH side of every trade) and number of
//     trades across ALL wallets in a rolling hour. Over either -> the signer
//     PAUSES all trading until an admin resumes it.
//   - per wallet: BCH traded by one wallet in a rolling hour. Over it -> that
//     wallet's trades are refused for the rest of the hour (no global pause).
//     The limit follows the wallet's own guardrails: its daily budget (chosen
//     by the user at setup), or the operator default if that is higher, so the
//     breaker never blocks trading the user allowed.
//
// Every trip sends an alert. The paused flag is saved to disk, so restarting
// the signer does not silently unpause it. Resuming needs the separate admin
// secret (SIGNER_ADMIN_SECRET), not the bot's secret, so a compromised bot
// cannot switch the breaker back off.
//
// Withdrawals are never blocked: they can only pay the wallet's owner.
// This does NOT help if the raw trading key is stolen and used elsewhere;
// then only the wallets' on-chain caps apply.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

export interface BreakerLimits {
  globalSatsPerHour: bigint;
  globalTradesPerHour: number;
  walletSatsPerHour: bigint;
}

export interface BreakerState { paused: boolean; reason: string | null; since: number | null }

const HOUR = 3_600_000;

export class CircuitBreaker {
  private events: Array<{ at: number; wallet: string; sats: bigint }> = [];
  private state: BreakerState = { paused: false, reason: null, since: null };

  constructor(
    readonly limits: BreakerLimits,
    private opts: { file?: string; alert?: (text: string) => Promise<void> | void; now?: () => number } = {},
  ) {
    if (opts.file && existsSync(opts.file)) {
      try { this.state = JSON.parse(readFileSync(opts.file, 'utf-8')) as BreakerState; } catch { /* unreadable: start unpaused, but say so */ }
    }
  }

  private now() { return this.opts.now?.() ?? Date.now(); }
  private prune() { const cut = this.now() - HOUR; this.events = this.events.filter(e => e.at > cut); }
  private save() { if (this.opts.file) writeFileSync(this.opts.file, JSON.stringify(this.state)); }
  private alert(text: string) { try { void this.opts.alert?.(text); } catch { /* alerting must never break trading checks */ } }

  get status(): BreakerState & { hourSats: string; hourTrades: number } {
    this.prune();
    return { ...this.state, hourSats: this.events.reduce((t, e) => t + e.sats, 0n).toString(), hourTrades: this.events.length };
  }

  /** Hourly limit for a wallet whose own daily budget is `walletDaily` (if known). */
  walletLimit(walletDaily?: bigint): bigint {
    return walletDaily !== undefined && walletDaily > this.limits.walletSatsPerHour ? walletDaily : this.limits.walletSatsPerHour;
  }

  /** Before a trade of `sats` (BCH side) for `wallet`. null = allowed, else the refusal. */
  check(wallet: string, sats: bigint, walletDaily?: bigint): { code: 'paused' | 'wallet_rate'; message: string } | null {
    if (this.state.paused) return { code: 'paused', message: `trading is paused by the safety switch (${this.state.reason}); withdrawals still work` };
    this.prune();
    const hour = this.events.reduce((t, e) => t + e.sats, 0n);
    const count = this.events.length;
    if (hour + sats > this.limits.globalSatsPerHour || count + 1 > this.limits.globalTradesPerHour) {
      this.pause(hour + sats > this.limits.globalSatsPerHour
        ? `${hour + sats} sats traded in the last hour, over ${this.limits.globalSatsPerHour}`
        : `${count + 1} trades in the last hour, over ${this.limits.globalTradesPerHour}`);
      return { code: 'paused', message: `trading is paused by the safety switch (${this.state.reason}); withdrawals still work` };
    }
    const mine = this.events.filter(e => e.wallet === wallet).reduce((t, e) => t + e.sats, 0n);
    const cap = this.walletLimit(walletDaily);
    if (mine + sats > cap) {
      this.alert(`⚠️ Minty signer: wallet ${wallet.slice(0, 24)}… hit its hourly limit (${mine + sats} > ${cap} sats). Its trades are refused for the rest of the hour.`);
      return { code: 'wallet_rate', message: 'this wallet traded unusually much in the last hour; try again later' };
    }
    return null;
  }

  /** After a trade was actually broadcast. */
  record(wallet: string, sats: bigint) {
    this.events.push({ at: this.now(), wallet, sats });
  }

  pause(reason: string) {
    if (this.state.paused) return;
    this.state = { paused: true, reason, since: this.now() };
    this.save();
    this.alert(`🛑 Minty signer PAUSED all trading: ${reason}. Withdrawals still work. Resume with POST /admin/resume (admin secret) once checked.`);
  }

  resume() {
    this.state = { paused: false, reason: null, since: null };
    this.events = [];
    this.save();
    this.alert('✅ Minty signer resumed trading.');
  }
}

/** Limits from env (sats as integers). Defaults suit the chipnet test. */
export function breakerLimitsFromEnv(env: NodeJS.ProcessEnv = process.env): BreakerLimits {
  const int = (k: string, d: string) => { const v = env[k] ?? d; if (!/^\d{1,18}$/.test(v)) throw new Error(`${k} must be a whole number`); return v; };
  return {
    globalSatsPerHour: BigInt(int('SIGNER_BREAKER_SATS_PER_HOUR', '2000000000')),      // 20 BCH
    globalTradesPerHour: Number(int('SIGNER_BREAKER_TRADES_PER_HOUR', '600')),
    walletSatsPerHour: BigInt(int('SIGNER_BREAKER_WALLET_SATS_PER_HOUR', '300000000')), // 3 BCH
  };
}
