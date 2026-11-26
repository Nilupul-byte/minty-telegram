// Display currency: each user picks how prices and values are shown (Settings).
// Display only: orders, quotes and the signer stay in BCH/sats, so a trigger
// never moves when BCH/fiat moves. On chipnet, fiat is the MAINNET BCH rate
// applied to test coins, and every screen that shows it says so.
//
// Rates: BitPay's public rates (covers every currency below, incl. VES), then
// CoinGecko (no VES) as a fallback. Cached; no user data is ever sent.
import { fmtPrice, fmtSmall } from './trade-parse.js';

export const CURRENCIES = [
  { code: 'BCH', label: 'BCH', symbol: '' },
  { code: 'USD', label: '🇺🇸 USD', symbol: '$' },
  { code: 'EUR', label: '🇪🇺 EUR', symbol: '€' },
  { code: 'ARS', label: '🇦🇷 ARS', symbol: 'AR$' },
  { code: 'BRL', label: '🇧🇷 BRL', symbol: 'R$' },
  { code: 'PHP', label: '🇵🇭 PHP', symbol: '₱' },
  { code: 'VES', label: '🇻🇪 VES', symbol: 'Bs.' },
  { code: 'GBP', label: '🇬🇧 GBP', symbol: '£' },
  { code: 'JPY', label: '🇯🇵 JPY', symbol: '¥' },
  { code: 'AUD', label: '🇦🇺 AUD', symbol: 'A$' },
] as const;
export type CurrencyCode = (typeof CURRENCIES)[number]['code'];
export const isCurrency = (c: unknown): c is CurrencyCode => CURRENCIES.some(x => x.code === c);

const FIAT = CURRENCIES.filter(c => c.code !== 'BCH').map(c => c.code);
const FRESH_MS = 5 * 60_000;   // refetch after 5 min
const STALE_MS = 60 * 60_000;  // keep showing a last-good rate for up to 1 h if both sources fail
const RETRY_MS = 60_000;       // after a failed refresh, wait this long before trying again

/** Fiat per 1 BCH, by currency code. */
export type Rates = Partial<Record<CurrencyCode, number>>;
type Fetch = (url: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean; json(): Promise<unknown> }>;

async function getJson(f: Fetch, url: string): Promise<unknown> {
  const r = await f(url, { signal: AbortSignal.timeout(5_000) });
  if (!r.ok) throw new Error(`HTTP error from ${new URL(url).host}`);
  return r.json();
}

/** Parses BitPay's /rates/BCH ({ data: [{ code, rate }] }). */
export function parseBitpay(j: unknown): Rates {
  const out: Rates = {};
  const data = (j as { data?: Array<{ code?: unknown; rate?: unknown }> })?.data;
  if (Array.isArray(data)) for (const r of data) if (isCurrency(r.code) && r.code !== 'BCH' && typeof r.rate === 'number' && r.rate > 0) out[r.code] = r.rate;
  return out;
}

/** Parses CoinGecko's simple/price ({ 'bitcoin-cash': { usd: 1, ... } }). */
export function parseCoingecko(j: unknown): Rates {
  const out: Rates = {};
  const m = (j as Record<string, Record<string, unknown>>)?.['bitcoin-cash'];
  if (m) for (const c of FIAT) { const v = m[c.toLowerCase()]; if (typeof v === 'number' && v > 0) out[c] = v; }
  return out;
}

export class RateFeed {
  private rates: Rates = {};
  private at = -Infinity;       // last successful refresh
  private tried = -Infinity;    // last attempt (success or not)
  private inflight: Promise<void> | null = null;
  constructor(private f: Fetch = fetch as unknown as Fetch, private now: () => number = Date.now) {}

  /**
   * Fiat per BCH for `code`, or null (BCH, or no usable rate). Never throws.
   * Never makes a screen wait on a slow source once a rate is known: a stale
   * rate is served while a background refresh runs; failed attempts are
   * retried at most once a minute.
   */
  async rate(code: CurrencyCode): Promise<number | null> {
    if (code === 'BCH') return null;
    const t = this.now();
    if (t - this.at > FRESH_MS && t - this.tried > RETRY_MS) {
      this.tried = t;
      this.inflight ??= this.refresh().finally(() => { this.inflight = null; });
    }
    if (this.at === -Infinity && this.inflight) await this.inflight; // first ever fetch: wait once
    return this.now() - this.at <= STALE_MS ? (this.rates[code] ?? null) : null;
  }

  private async refresh(): Promise<void> {
    let r: Rates = {};
    try { r = parseBitpay(await getJson(this.f, 'https://bitpay.com/rates/BCH')); } catch { /* fall back */ }
    if (FIAT.some(c => r[c] === undefined)) {
      try { r = { ...parseCoingecko(await getJson(this.f, `https://api.coingecko.com/api/v3/simple/price?ids=bitcoin-cash&vs_currencies=${FIAT.join(',').toLowerCase()}`)), ...r }; } catch { /* keep what we have */ }
    }
    if (Object.keys(r).length) { this.rates = { ...this.rates, ...r }; this.at = this.now(); }
  }
}

/**
 * Fiat text. Amounts: 2 decimals (0 for JPY), "<$0.01" below a cent. Prices
 * (often tiny for tokens): 4 significant digits, e.g. "$0.00002462".
 * Symbols ending in "." get a space ("Bs. 12.00").
 */
export function fmtFiat(v: number, code: CurrencyCode, kind: 'amount' | 'price' = 'amount'): string {
  const sym = CURRENCIES.find(c => c.code === code)!.symbol;
  const abs = Math.abs(v);
  const dp = code === 'JPY' ? 0 : 2;
  const grouped = (x: number) => x.toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });
  let num: string;
  if (abs === 0) num = '0';
  else if (kind === 'amount') num = abs < 10 ** -dp ? `<${(10 ** -dp).toFixed(dp)}` : grouped(abs);
  else num = abs >= 1000 ? grouped(abs) : fmtSmall(abs);
  const lt = num.startsWith('<') ? '<' : '';
  return `${lt}${v < 0 ? '−' : ''}${sym}${sym.endsWith('.') ? ' ' : ''}${num.replace(/^</, '')}`;
}

/**
 * Formatters for one screen in the user's currency. BCH (or no rate): prices
 * in sats, no fiat. Fiat: "$0.0000246 (11.91 sats)" and "≈ $1.23" suffixes,
 * plus a one-line note for the screen footer.
 */
export interface Money {
  code: CurrencyCode;
  /** Token price (sats per token) as text, e.g. "11.91 sats" or "$0.0000246 (11.91 sats)". */
  px(satsPerToken: number): string;
  /** Short form for buttons: "11.91 sats" or "$0.0000246". */
  pxShort(satsPerToken: number): string;
  /** " (≈ $1.23)" for an amount of sats, or "" in BCH mode. HTML ("&lt;$0.01"). */
  approx(sats: bigint): string;
  /** Footer line when fiat was shown on this screen, else "". */
  note(): string;
}

export function makeMoney(code: CurrencyCode, ratePerBch: number | null, opts: { testnet: boolean }): Money {
  let used = false;
  if (code === 'BCH' || !ratePerBch) {
    return {
      code: 'BCH',
      px: p => `${fmtPrice(p)} sats`,
      pxShort: p => `${fmtPrice(p)} sats`,
      approx: () => '',
      note: () => (code !== 'BCH' && !ratePerBch ? `\n<i>${code} rate unavailable right now, showing BCH.</i>` : ''),
    };
  }
  const perSat = ratePerBch / 1e8;
  return {
    code,
    px: p => { used = true; return `${fmtFiat(p * perSat, code, 'price')} (${fmtPrice(p)} sats)`; },
    pxShort: p => { used = true; return fmtFiat(p * perSat, code, 'price'); },
    // HTML: "<$0.01" must be escaped, or Telegram rejects the whole message.
    approx: sats => { used = true; return ` (≈ ${fmtFiat(Number(sats) * perSat, code).replace('<', '&lt;')})`; },
    note: () => (used
      ? `\n\n<i>💱 ${code} at the ${opts.testnet ? 'mainnet ' : ''}BCH rate (1 BCH = ${fmtFiat(ratePerBch, code)})${opts.testnet ? '. Test coins have no real value.' : ''}</i>`
      : ''),
  };
}
