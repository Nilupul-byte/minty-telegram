import { net } from '../network.js';
// Pure parsing/formatting for the trading commands (unit-tested).

export const SATS_PER_BCH = 100_000_000n;

/** "0.005" (BCH or tBCH), "0.005bch", "50000sats" -> sats. Null if invalid or not positive. */
export function parseBchAmount(s: string | undefined): bigint | null {
  if (!s) return null;
  const t = s.trim().toLowerCase();
  const sats = t.match(/^(\d{1,15})\s*(sats?|sat)$/);
  if (sats) return BigInt(sats[1]) > 0n ? BigInt(sats[1]) : null;
  const m = t.match(/^(\d{0,8})(?:\.(\d{1,8}))?\s*(t?bch)?$/);
  if (!m || (!m[1] && !m[2])) return null;
  const v = BigInt(m[1] || '0') * SATS_PER_BCH + BigInt((m[2] ?? '').padEnd(8, '0') || '0');
  return v > 0n ? v : null;
}

/** "25%" or "25" -> 2500 bps. 0 < pct <= 100, up to 2 decimals. */
export function parsePercent(s: string | undefined): bigint | null {
  if (!s) return null;
  const m = s.trim().match(/^(\d{1,3})(?:\.(\d{1,2}))?%?$/);
  if (!m) return null;
  const bps = BigInt(m[1]) * 100n + BigInt((m[2] ?? '').padEnd(2, '0') || '0');
  return bps > 0n && bps <= 10000n ? bps : null;
}

export type Trigger = { price: number; label: string };

/**
 * "-10%" / "+25%" relative to the current price, or "@5.2" / "5.2" absolute
 * (sats per token unit, same unit /price shows).
 */
export function parseTrigger(s: string | undefined, current: number): Trigger | null {
  if (!s) return null;
  const t = s.trim();
  const rel = t.match(/^([+-])(\d{1,3}(?:\.\d{1,2})?)%$/);
  if (rel) {
    const pct = Number(rel[2]);
    if (pct <= 0 || (rel[1] === '-' && pct >= 100) || pct > 1000) return null;
    const price = current * (1 + (rel[1] === '+' ? pct : -pct) / 100);
    return { price, label: `${rel[1]}${pct}%` };
  }
  const abs = t.match(/^@?(\d+(?:\.\d+)?)$/);
  if (abs) {
    const price = Number(abs[1]);
    return price > 0 && Number.isFinite(price) ? { price, label: `@${fmtPrice(price)}` } : null;
  }
  return null;
}

/** "10,25,50" -> [10, 25, 50]: 1..8 distinct levels, each 0 < x < 1000. */
export function parseLevels(s: string | undefined): number[] | null {
  if (!s) return null;
  const xs = s.split(',').map(x => x.trim().replace(/^[+-]/, '').replace(/%$/, '')).map(Number);
  if (xs.length < 1 || xs.length > 8 || xs.some(x => !Number.isFinite(x) || x <= 0 || x >= 1000)) return null;
  if (new Set(xs).size !== xs.length) return null;
  return xs;
}

export function fmtPrice(p: number): string {
  if (!Number.isFinite(p)) return '?';
  return p >= 1 ? p.toPrecision(6).replace(/\.?0+$/, '') : fmtSmall(p);
}

const SUBSCRIPT = '₀₁₂₃₄₅₆₇₈₉';
/**
 * A number below 1 with 4 significant digits, never "e-7": up to 3 zeros after
 * the point are written out (0.0002462), more become a subscript count
 * (0.0₆1234 = 0.0000001234), the way trading screens show tiny prices.
 */
export function fmtSmall(x: number): string {
  if (!Number.isFinite(x)) return '?';
  if (x === 0) return '0';
  if (x < 0) return `-${fmtSmall(-x)}`;
  const [mant, e] = x.toExponential(3).split('e');
  const exp = Number(e);
  if (exp >= 0) return x.toPrecision(4).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
  const digits = mant.replace('.', '').replace(/0+$/, '') || '0';
  const zeros = -exp - 1;
  return zeros <= 3
    ? `0.${'0'.repeat(zeros)}${digits}`
    : `0.0${[...String(zeros)].map(c => SUBSCRIPT[Number(c)]).join('')}${digits}`;
}

export function fmtBch(sats: bigint): string {
  const neg = sats < 0n;
  const a = neg ? -sats : sats;
  const s = `${a / SATS_PER_BCH}.${(a % SATS_PER_BCH).toString().padStart(8, '0')}`.replace(/0+$/, '').replace(/\.$/, '');
  return `${neg ? '-' : ''}${s} ${net().unit}`;
}

export function fmtInt(n: bigint): string {
  return n.toLocaleString('en-US');
}

export function shortCat(c: string): string {
  return `${c.slice(0, 8)}…`;
}

/**
 * Token amounts: everything internal (orders, the signer, the chain) is in raw
 * units; people read and type whole tokens. MINTY has 2 decimals, so
 * 3127653 raw = "31,276.53".
 */
export function fmtTokens(raw: bigint, decimals: number): string {
  if (decimals <= 0) return fmtInt(raw);
  const neg = raw < 0n;
  const a = neg ? -raw : raw;
  const unit = 10n ** BigInt(decimals);
  const frac = (a % unit).toString().padStart(decimals, '0').replace(/0+$/, '');
  return `${neg ? '-' : ''}${fmtInt(a / unit)}${frac ? `.${frac}` : ''}`;
}

/** "31,276.53" / "1500" -> raw units; null if invalid, not positive, or more decimals than the token has. */
export function parseTokenAmount(text: string, decimals: number): bigint | null {
  const t = text.replace(/[,_\s]/g, '');
  const m = /^(\d{1,30})(?:\.(\d+))?$/.exec(t);
  if (!m) return null;
  const frac = m[2] ?? '';
  if (frac.length > decimals) return null;
  const raw = BigInt(m[1]) * 10n ** BigInt(decimals) + (frac ? BigInt(frac.padEnd(decimals, '0')) : 0n);
  return raw > 0n ? raw : null;
}

/** Price per raw unit (what pools, orders and the signer use) -> per whole token, for display and typed prices. */
export function perWholeToken(satsPerRaw: number, decimals: number): number {
  return satsPerRaw * 10 ** decimals;
}
