// Button UI for Smart Wallets (DM only; chipnet or mainnet, see src/network.ts). Plain code, never the
// LLM. Every screen is a message with inline buttons that is edited in place;
// typed input (custom amounts, addresses) uses ForceReply prompts.
//
// Flow (BasedBot-style trade dashboard):
//   Home ─ Buy / Sell / Positions / Orders / Wallets / Deposit / Withdraw / Settings
//   Paste a token id (or name) anywhere ─> Token dashboard:
//     info card (Pool Info / Token Info / wallet), auto-refresh 10 s
//     🟢 one-tap buys · 🔴 one-tap sells · B/S slippage · wallet ⇄ · Orders · Alert · Limit/TP/SL
//     ⬅️ 🔄 🗑
//   Wallets ─ list · details · ➕ New: ⚡ Default (convenience) or 🛠 Custom guardrails
// Button colors use Bot API 9.4 `style` (success/danger/primary); older clients show plain buttons.
//
// Callback data is short (Telegram caps it at 64 bytes): the token, draft and
// pending-input state live in a per-user session; buttons carry only small
// indexes and ids. A stale button with no session just re-renders Home.
import type { InlineKeyboard, TgCallbackQuery, TgMessage } from './types.js';
import type { TelegramWalletRow, TelegramUserSettings, TelegramOrderRow } from '../db/index.js';
import type { Wallet, WalletJson } from '../vault/wallet-record.js';
import type { VaultBalance, AddressCheck } from '../vault/service.js';
import type { TradeDeps } from './trade-commands.js';
import { DEFAULT_SLIPPAGE_BPS, ORDER_TTL_DAYS, MAX_OPEN_ORDERS, explainFailure, orderLine, placeOnchainOrder, tokenCoins } from './trade-commands.js';
import { poolFee, sellQuote, CHART_RANGES, type ChartRange, type PoolFee } from '../vault/market.js';
import { chartPng, chartStats } from './chart.js';
import { CURRENCIES, isCurrency, makeMoney, type CurrencyCode, type Money } from './fiat.js';
import type { TradeRequest } from '../signer/policy.js';
import { CUSTOM_CHOICES, DEFAULT_GUARDRAILS, WALLET_NOUN, validateGuardrails, type Guardrails } from '../vault/presets.js';
import { fmtInt, fmtPrice, fmtTokens, parseBchAmount, parsePercent, parseTokenAmount, perWholeToken, SATS_PER_BCH } from './trade-parse.js';
import { net } from '../network.js';
import tokenEmojiMap from './token-emoji.json' with { type: 'json' };

// ---------- deps ----------

export interface UiIo {
  send(chatId: number, html: string, o?: { keyboard?: InlineKeyboard; forceReply?: { placeholder: string } }): Promise<{ message_id: number }>;
  edit(chatId: number, messageId: number, html: string, o?: { keyboard?: InlineKeyboard }): Promise<void>;
  answer(callbackId: string, text?: string, alert?: boolean): Promise<void>;
  sendDocument(chatId: number, filename: string, content: string, caption: string): Promise<void>;
  /** Delete a message (🗑, and replacing a dashboard after a trade). */
  remove?(chatId: number, messageId: number): Promise<void>;
  /** 📊 chart: a PNG with an HTML caption, and swapping it in place. Absent = no charts. */
  sendPhoto?(chatId: number, png: Uint8Array, captionHtml: string, o?: { keyboard?: InlineKeyboard }): Promise<{ message_id: number }>;
  editPhoto?(chatId: number, messageId: number, png: Uint8Array, captionHtml: string, o?: { keyboard?: InlineKeyboard }): Promise<void>;
}

export interface UiDeps {
  network: string;
  io: UiIo;
  wallets: {
    list(userId: number): TelegramWalletRow[];
    get(userId: number, id: number): TelegramWalletRow | null;
    active(userId: number): TelegramWalletRow | null;
    add(r: { user_id: number; network: string; withdraw_address: string; vault_address: string; params_json: string; preset: string }): TelegramWalletRow;
    /** false = refused: orders still hold the wallet's funds. */
    archive(userId: number, id: number): boolean;
    orderFunds(userId: number, id: number): { open: number; returning: number };
    settings(userId: number): TelegramUserSettings;
    updateSettings(userId: number, patch: Partial<Omit<TelegramUserSettings, 'user_id'>>): void;
  };
  vault: {
    parse(json: WalletJson): Wallet;
    toJson(v: Wallet): WalletJson;
    address(v: Wallet): string;
    parseAddress(input: string): AddressCheck;
    balance(v: Wallet): Promise<VaultBalance>;
    budget(v: Wallet): Promise<{ sats: bigint; trades: bigint; resetsAt: bigint | null } | null>;
    withdrawAll(v: Wallet): Promise<string[]>;
    /** Withdraw an exact amount via the signer (withdrawSome); the rest stays in the wallet. */
    withdrawSome?(v: Wallet, what: { sats: bigint } | { category: string; tokens: bigint }): Promise<{ ok: true; txid: string; sentSats: string; sentTokens: string; fee: string } | { ok: false; code: string; message: string }>;
    /** New Smart Wallet (v1) via the signer, with these guardrails. */
    create(withdrawLockingBytecode: Uint8Array, g: Guardrails): Promise<Wallet | { vault: Wallet; genesisTxid?: string }>;
    /** This wallet's trading PnL (from the signer's ledger), by wallet address. Owner-only. */
    pnl?(walletAddress: string): Promise<WalletPnlView | null>;
    /** Self-contained rescue file (JSON text): params + redeem script + how to withdraw without Minty. */
    rescueFile?(w: TelegramWalletRow, v: Wallet, genesisTxid?: string): string;
  };
  trade: TradeDeps;
  /** Fiat per BCH for display (src/telegram/fiat.ts). Absent = BCH only. */
  fiat?: { rate(code: CurrencyCode): Promise<number | null> };
  now?: () => number;
  /** Token dashboard auto-refresh period (ms). Off when unset (tests). */
  autoRefreshMs?: number;
}

// ---------- session ----------

/** dip = on-chain limit buy, tp = on-chain take-profit, alert = message only. (Stop-losses retired 2026-11-21.) */
type LimitKind = 'dip' | 'tp' | 'alert';
export interface WalletPnlView {
  trades: number; volumeSats: bigint; realizedSats: bigint; unrealizedSats: bigint; openValueSats: bigint;
  tokens: Array<{ category: string; heldTokens: bigint; costSats: bigint; valueSats: bigint | null; realizedSats: bigint }>;
  /** When the numbers were computed (they refresh about once a minute). */
  at: number;
}

type PendingKind = 'buyAmount' | 'sellPct' | 'limitTrigger' | 'limitBuyAmount' | 'withdrawAddress' | 'withdrawSats' | 'withdrawTokens';

interface Session {
  panel?: { chatId: number; messageId: number };
  token?: { category: string; amountSats: bigint; walletId: number | null };
  limit?: { kind: LimitKind; triggerPct: number; amountSats: bigint; sellBps: bigint };
  draft?: { preset: 'default' | 'custom'; g: Guardrails; step: 'choose' | 'custom' | 'address' };
  /** promptId: the bot's question message, deleted once answered (clears Telegram's grey input hint). */
  pending?: { kind: PendingKind; expires: number; promptId?: number };
  positions?: string[];
  withdrawWalletId?: number;
  /** Token categories on the withdraw screen (buttons carry an index). */
  withdrawTokens?: string[];
  withdrawCategory?: string;
  /** Pending second tap for a high-impact buy. */
  confirmBuy?: { data: string; until: number };
  /** The open 📊 chart message: its range buttons redraw it in place. */
  chart?: { category: string; messageId: number };
}

const sessions = new Map<number, Session>();

// Button taps per user: at most RATE_MAX in RATE_WINDOW_MS (flood guard for Electrum and the signer).
const RATE_MAX = 15;
const RATE_WINDOW_MS = 10_000;
const taps = new Map<number, number[]>();
function rateOk(userId: number, now: number): boolean {
  const recent = (taps.get(userId) ?? []).filter(t => now - t < RATE_WINDOW_MS);
  recent.push(now);
  taps.set(userId, recent);
  return recent.length <= RATE_MAX;
}
const session = (userId: number): Session => {
  let s = sessions.get(userId);
  if (!s) { s = {}; sessions.set(userId, s); }
  return s;
};
/** Test helper. */
export function resetUiSessions() { sessions.clear(); taps.clear(); }

const BUY_PRESETS = [100_000n, 500_000n, 1_000_000n, 5_000_000n];
/** One-tap buy buttons on the dashboard. */
const QUICK_BUYS = BUY_PRESETS.slice(0, 3);
const AUTO_REFRESH_TICKS = 18; // x 10 s = 3 minutes
const HIGH_IMPACT_PCT = 15;
const TRIGGERS: Record<LimitKind, number[]> = { dip: [-10, -25, -50], tp: [25, 50, 100], alert: [-10, 10, 25] };
const SLIPPAGES = [100, 200, 500, 1000];
/** Coin label, address prefix, explorer: follow this process's network (src/network.ts). */
const U = () => net().unit;
const PFX = () => net().prefix;
const EXPLORER = () => net().explorerTx;
/**
 * A token's custom emoji (its icon, from scripts/token-emoji.ts) or a plain 🪙.
 * Telegram shows the emoji inline, icon-sized; bots may send custom emoji since Bot API 9.4.
 */
export function tokenEmoji(category: string, map: Record<string, Record<string, string>> = tokenEmojiMap as Record<string, Record<string, string>>): string {
  const id = map[net().network]?.[category];
  return id && /^\d{1,25}$/.test(id) ? `<tg-emoji emoji-id="${id}">🪙</tg-emoji>` : '🪙';
}

/** Display decimals of a token (published metadata; 0 = raw units when unknown). Cached by the market. */
async function decOf(d: UiDeps, category: string): Promise<number> {
  return (await d.trade.tokenMeta?.(category).catch(() => null))?.decimals ?? 0;
}
async function decMap(d: UiDeps, categories: string[]): Promise<Map<string, number>> {
  const uniq = [...new Set(categories)];
  const ds = await Promise.all(uniq.map(c => decOf(d, c)));
  return new Map(uniq.map((c, i) => [c, ds[i]]));
}
/** "· chipnet test" / "· Bitcoin Cash" after the Minty title. */
const netTag = () => (net().testCoins ? `${net().network} test` : 'Bitcoin Cash');
/** Bottom line of the welcome screen: what the coins are worth and the risk. */
const riskNote = () => (net().testCoins
  ? '<i>Test coins only.</i>'
  : '<i>⚠️ Early release: only deposit what you can afford to lose.</i>');
const PENDING_MS = 5 * 60_000;

// ---------- formatting ----------

export function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
const btn = (text: string, data: string, style?: 'primary' | 'success' | 'danger') => ({ text, callback_data: data, ...(style ? { style } : {}) });
const navRow = () => [btn('⬅️', 'h', 'primary'), btn('🔄', 't:r', 'primary'), btn('🗑', 'del', 'danger')];
const cycle = <T,>(xs: readonly T[], cur: T): T => xs[(xs.indexOf(cur) + 1) % xs.length];
const tick = (on: boolean, text: string) => (on ? `✅ ${text}` : text);

/** "0.005" style, trimmed, for buttons and lines. */
export function bchShort(sats: bigint): string {
  const neg = sats < 0n;
  const a = neg ? -sats : sats;
  const s = `${a / SATS_PER_BCH}.${(a % SATS_PER_BCH).toString().padStart(8, '0')}`.replace(/0+$/, '').replace(/\.$/, '');
  return `${neg ? '-' : ''}${s}`;
}
const shortAddr = (a: string) => { const x = a.replace(/^bchtest:|^bitcoincash:/, ''); return `${x.slice(0, 6)}…${x.slice(-4)}`; };

function tokenLabel(d: UiDeps, category: string): string {
  return d.trade.tokens.list.find(t => t.category === category)?.name ?? `${category.slice(0, 6)}…${category.slice(-4)}`;
}

function guardrailLines(g: { allowAnyToken: boolean; maxTradeLossSats: bigint; maxSellBps: bigint; maxLossPerWindowSats: bigint; maxTradesPerWindow: bigint }): string {
  return [
    `• Tokens: ${g.allowAnyToken ? 'any token with a Cauldron or Guanaco pool' : 'top tokens list'}`,
    `• Max per trade: ${bchShort(g.maxTradeLossSats)} ${U()}`,
    `• Max sell per trade: ${Number(g.maxSellBps) / 100}%`,
    `• Daily budget: ${bchShort(g.maxLossPerWindowSats)} ${U()}, ${g.maxTradesPerWindow} trades`,
  ].join('\n');
}

// ---------- helpers ----------

function rescueText(d: UiDeps, w: TelegramWalletRow, v: Wallet, genesisTxid?: string): string {
  return d.vault.rescueFile
    ? d.vault.rescueFile(w, v, genesisTxid)
    : JSON.stringify({ network: w.network, wallet: w.label, vaultAddress: w.vault_address, withdrawAddress: w.withdraw_address, ...JSON.parse(w.params_json) }, null, 2);
}

function walletVault(d: UiDeps, w: TelegramWalletRow): Wallet {
  return d.vault.parse(JSON.parse(w.params_json) as WalletJson);
}

function heldOf(b: VaultBalance, category: string): bigint {
  return b.tokens.filter(t => t.category === category && !t.nft).reduce((s, t) => s + t.amount, 0n);
}

function resolveAnyToken(d: UiDeps, input: string): string | null {
  const q = input.trim().toLowerCase();
  const byName = d.trade.tokens.list.find(t => t.name?.toLowerCase() === q);
  if (byName) return byName.category;
  if (/^[0-9a-f]{64}$/.test(q)) return q;
  return null;
}

interface Screen { html: string; keyboard?: InlineKeyboard }

const menuRow = (back?: { text: string; data: string }) => [...(back ? [btn(back.text, back.data)] : []), btn('⌂ Menu', 'h')];

// ---------- screens ----------

/** This user's display currency for one screen (BCH when unset or no rate). */
async function moneyFor(d: UiDeps, userId: number): Promise<Money> {
  const raw = d.wallets.settings(userId).currency;
  const code: CurrencyCode = isCurrency(raw) ? raw : 'BCH';
  const rate = code === 'BCH' || !d.fiat ? null : await d.fiat.rate(code).catch(() => null);
  return makeMoney(code, rate, { testnet: d.network !== 'mainnet' });
}

/** What a wallet has locked in open on-chain orders (not part of its balance until they fill or are cancelled). */
function lockedInOrders(d: UiDeps, userId: number, walletId: number): { orders: number; sats: bigint; tokenOrders: number } {
  let orders = 0, sats = 0n, tokenOrders = 0;
  for (const o of d.trade.orders.list(userId, 'open')) {
    if (o.wallet_id !== walletId || !o.onchain || o.onchain === '[]') continue;
    orders++;
    try {
      for (const c of JSON.parse(o.onchain) as Array<{ side: string; satoshis: string }>) {
        if (c.side === 'buy') sats += BigInt(c.satoshis); else tokenOrders++;
      }
    } catch { /* ignore a malformed row */ }
  }
  return { orders, sats, tokenOrders };
}

async function homeScreen(d: UiDeps, userId: number): Promise<Screen> {
  const wallets = d.wallets.list(userId);
  const active = d.wallets.active(userId);
  if (wallets.length === 0) {
    return {
      html: `🍃 <b>Minty</b> · ${esc(netTag())}\n\nTrade Bitcoin Cash tokens right from chat with a <b>${WALLET_NOUN}</b>:\n\n🔐 Withdrawals only ever go to <b>your</b> address, and anyone can trigger them, even if Minty is offline\n🛡 Minty's key trades only inside the guardrails you choose\n⚡ Trades are instant (0-conf)\n\n${riskNote()}\n\n💬 Or just ask me anything about Bitcoin Cash.`,
      keyboard: [[btn(`➕ Create ${WALLET_NOUN}`, 'w:n', 'success')]],
    };
  }
  const m = await moneyFor(d, userId);
  const lines = await Promise.all(wallets.map(async w => {
    const v = walletVault(d, w);
    const b = await d.vault.balance(v).catch(() => null);
    const bal = b ? `<b>${bchShort(b.sats)}</b> ${U()}${m.approx(b.sats)}${b.tokens.length ? ` · ${b.tokens.length} token${b.tokens.length > 1 ? 's' : ''}` : ''}` : '<i>unavailable</i>';
    const locked = lockedInOrders(d, userId, w.id);
    const lockLine = locked.orders ? `\n🔒 In ${locked.orders} open order${locked.orders > 1 ? 's' : ''}: ${locked.sats ? `${bchShort(locked.sats)} ${U()}` : ''}${locked.sats && locked.tokenOrders ? ' + ' : ''}${locked.tokenOrders ? `tokens (${locked.tokenOrders} take-profit${locked.tokenOrders > 1 ? 's' : ''})` : ''}` : '';
    return `💼 <b>${esc(w.label)}</b>${w.id === active?.id ? ' 🟢' : ''} ${bal}${lockLine}\n<code>${esc(d.vault.address(v))}</code>`;
  }));
  return {
    html: `🍃 <b>Minty</b> · ${esc(netTag())}\n\n${lines.join('\n\n')}\n\n🚀 Paste a token id${net().testCoins ? ' (or a name like <b>TEST</b>)' : ''} to open its trade dashboard.\n💬 Or just ask me anything about Bitcoin Cash.${m.note()}`,
    keyboard: [
      [btn('🟢 Buy', 'b', 'success'), btn('🔴 Sell', 's', 'danger')],
      [btn('📊 Positions', 'p'), btn('📈 PnL', 'n'), btn('⏰ Orders', 'o')],
      [btn('👛 Wallets', 'w'), btn('📥 Deposit', 'd'), btn('📤 Withdraw', 'x')],
      [btn('⚙️ Settings', 'g'), btn('🔄 Refresh', 'h', 'primary')],
    ],
  };
}

async function buyPickScreen(d: UiDeps, userId: number): Promise<Screen> {
  const list = d.trade.tokens.list;
  const m = await moneyFor(d, userId);
  const [prices, decs] = await Promise.all([
    Promise.all(list.map(t => d.trade.price(t.category, 'display').catch(() => null))),
    decMap(d, list.map(t => t.category)),
  ]);
  const kb: InlineKeyboard = [];
  // Prices are per raw unit: show them per whole token (MINTY has 2 decimals).
  list.forEach((t, i) => { if (prices[i]) kb.push([btn(`${tokenLabel(d, t.category)} · ${m.pxShort(perWholeToken(prices[i]!.price, decs.get(t.category) ?? 0))}`, `t:o:${i}`)]); });
  kb.push(menuRow());
  return { html: `🟢 <b>Buy</b>\n\nPick a token, or paste any token id with a Cauldron or Guanaco pool.${m.note()}`, keyboard: kb };
}

/** 📈 PnL for one wallet (the active one by default). Owner-only: the wallet is looked up by this user. */
async function pnlScreen(d: UiDeps, userId: number, walletId?: number): Promise<Screen> {
  const w = (walletId ? d.wallets.get(userId, walletId) : null) ?? d.wallets.active(userId);
  if (!w) return homeScreen(d, userId);
  const v = walletVault(d, w);
  const others = d.wallets.list(userId).filter(x => x.id !== w.id).slice(0, 3);
  const kb: InlineKeyboard = [
    ...(others.length ? [others.map(x => btn(x.label, `n:${x.id}`))] : []),
    [btn('🔄 Refresh', `n:${w.id}`), btn('⌂ Menu', 'h')],
  ];
  const p = d.vault.pnl ? await d.vault.pnl(d.vault.address(v)).catch(() => null) : null;
  if (!d.vault.pnl) return { html: '📈 <b>PnL</b>\n\nPnL tracking is not switched on.', keyboard: kb };
  if (!p || p.trades === 0) return { html: `📈 <b>PnL · ${esc(w.label)}</b>\n\nNo trades yet. Your profit and loss shows up here after your first trade.`, keyboard: kb };
  const m = await moneyFor(d, userId);
  const sgn = (x: bigint) => `${x > 0n ? '+' : x < 0n ? '−' : ''}${bchShort(x < 0n ? -x : x)}`;
  const mark = (x: bigint) => (x > 0n ? '🟢' : x < 0n ? '🔴' : '⚪️');
  const total = p.realizedSats + p.unrealizedSats;
  const decs = await decMap(d, p.tokens.map(t => t.category));
  const rows = p.tokens
    .sort((a, b) => Number((b.valueSats ?? 0n) - (a.valueSats ?? 0n)))
    .slice(0, 12)
    .map(t => {
      const open = t.valueSats !== null && t.heldTokens > 0n ? t.valueSats - t.costSats : 0n;
      const tp = t.realizedSats + open;
      const held = t.heldTokens > 0n
        ? `\n   holding ${fmtTokens(t.heldTokens, decs.get(t.category) ?? 0)} · cost ${bchShort(t.costSats)} · worth ${t.valueSats !== null ? bchShort(t.valueSats) : '?'} ${U()}`
        : '\n   closed';
      return `${mark(tp)} ${tokenEmoji(t.category)} <b>${esc(tokenLabel(d, t.category))}</b> ${sgn(tp)} ${U()}${held}${t.realizedSats !== 0n ? ` · realized ${sgn(t.realizedSats)}` : ''}`;
    });
  const html = [
    `📈 <b>PnL · ${esc(w.label)}</b>`,
    '',
    `${mark(total)} Total: <b>${sgn(total)} ${U()}</b>${m.approx(total)}`,
    `Realized ${sgn(p.realizedSats)} · open ${sgn(p.unrealizedSats)} ${U()}`,
    `${p.trades} trades · ${bchShort(p.volumeSats)} ${U()} volume`,
    '',
    ...rows,
    '',
    `<i>Average cost, after network, DEX and Minty fees. Open positions are valued at what selling them now would actually return (price impact included). Updated ${Math.max(0, Math.round(((d.now?.() ?? Date.now()) - p.at) / 1000))}s ago.</i>${m.note()}`,
  ].join('\n');
  return { html, keyboard: kb };
}

async function positionsScreen(d: UiDeps, userId: number, forSell = false): Promise<Screen> {
  const w = d.wallets.active(userId);
  if (!w) return homeScreen(d, userId);
  const v = walletVault(d, w);
  const [b, m] = await Promise.all([d.vault.balance(v), moneyFor(d, userId)]);
  const s = session(userId);
  s.positions = b.tokens.filter(t => !t.nft).map(t => t.category);
  const rows = await Promise.all(s.positions.map(async c => {
    const [p, dec] = await Promise.all([d.trade.price(c, 'display').catch(() => null), decOf(d, c)]);
    const held = heldOf(b, c);
    const value = p ? BigInt(Math.floor(Number(held) * p.price)) : null;
    return `${tokenEmoji(c)} <b>${esc(tokenLabel(d, c))}</b>: ${fmtTokens(held, dec)}${value !== null ? ` ≈ ${bchShort(value)} ${U()}${m.approx(value)}` : ''}`;
  }));
  const kb: InlineKeyboard = s.positions.map((c, i) => [btn(`${forSell ? '🔴 Sell ' : ''}${tokenLabel(d, c)}`, `p:${i}`)]);
  kb.push(menuRow());
  return {
    html: `${forSell ? '🔴 <b>Sell</b>' : '📊 <b>Positions</b>'} · ${esc(w.label)}\n\nBCH: ${bchShort(b.sats)} ${U()}${m.approx(b.sats)}\n${rows.length ? rows.join('\n') : 'No tokens yet.'}${forSell && rows.length ? '\n\nPick one to sell.' : ''}${m.note()}`,
    keyboard: kb,
  };
}

async function tokenScreen(d: UiDeps, userId: number): Promise<Screen> {
  const s = session(userId);
  if (!s.token) return homeScreen(d, userId);
  const { category } = s.token;
  const wallets = d.wallets.list(userId);
  const w = (s.token.walletId !== null ? d.wallets.get(userId, s.token.walletId) : null) ?? d.wallets.active(userId);
  const [p, info] = await Promise.all([d.trade.price(category), d.trade.tokenInfo?.(category).catch(() => null) ?? Promise.resolve(null)]);
  const name = info?.symbol || info?.name || tokenLabel(d, category);
  if (!p) return { html: `🪙 <b>${esc(name)}</b>\n<code>${category}</code>\n\nNo pool found for this token (Cauldron or Guanaco).`, keyboard: [navRow()] };
  const st = d.wallets.settings(userId);
  // Decimals + icon: from the token info we just read, else the cached metadata.
  const [m, meta] = await Promise.all([moneyFor(d, userId), info ? Promise.resolve(info) : d.trade.tokenMeta?.(category).catch(() => null) ?? Promise.resolve(null)]);
  const dec = meta?.decimals ?? 0;
  const pct = (x: number | null | undefined) => (x === null || x === undefined ? '?' : `${x > 0 ? '+' : ''}${x.toFixed(1)}%`);
  const indexed = !!info && info.poolCount > 0;
  const liquidity = (indexed ? info!.liquiditySats : p.pool.utxo.satoshis) * 2n;
  // Sample buy (no chain read): its route says which pools and fees a trade really uses.
  const q = (() => { try { return d.trade.quote(p.pools ?? p.pool, 'buy', QUICK_BUYS[1]); } catch { return null; } })();
  const allFees = (p.pools ?? [p.pool]).flatMap(x => { try { return [poolFee(x)]; } catch { return []; } });
  const venues = [...new Set(allFees.map(f => f.kind))].sort().map(k => (k === 'cauldron' ? 'Cauldron V2' : 'Guanaco'));
  const feeText = feeRange(q?.poolFees?.length ? q.poolFees : allFees);

  // Card: header
  let html = `${tokenEmoji(category)} <b>${esc(name)}</b>${info?.name && info.symbol && info.name !== info.symbol ? ` | ${esc(info.name)}` : ''} / <b>${U()}</b>\n<code>${category}</code>`;

  // Pool Info
  html += `\n\n<b>Pool Info</b>`;
  html += `\n🏦 DEX: <b>${venues.length ? venues.join(' + ') : 'Cauldron V2'}</b> ✅`;
  html += `\n💵 Price: <b>${m.px(perWholeToken(p.price, dec))}</b>${info && (info.change24hPct !== null || info.change7dPct !== null) ? ` | 24h <b>${pct(info.change24hPct)}</b> | 7d <b>${pct(info.change7dPct)}</b>` : ''}`;
  html += `\n💧 Liq: <b>${bchShort(liquidity)} ${U()}</b>${m.approx(liquidity)}${indexed ? ` | ${info!.poolCount} pool${info!.poolCount === 1 ? '' : 's'}` : ' | on-chain, not yet on Cauldron'}`;
  if (info?.listedAt) {
    const days = Math.max(0, Math.floor(((d.now?.() ?? Date.now()) - info.listedAt) / 86_400_000));
    html += `\n🕒 Listed: <b>${days === 0 ? 'today' : `${days}d ago`}</b>`;
  }
  html += `\n⚖️ Cost: B <b>~1.4k sats</b> | S <b>~1.4k sats</b> + ${feeText}`;

  // Token Info: true for every CashToken by protocol (no token contract)
  html += `\n\n<b>Token Info</b>`;
  html += `\n🧾 Pool fee: <b>${feeText}</b>`;
  html += `\n💸 Tax: B <b>0%</b> | S <b>0%</b> | T <b>0%</b>`;
  html += `\n🧊 Freeze / blacklist: <b>impossible</b>`;
  html += `\n🏷 Metadata: ${info?.name || info?.symbol ? '<b>BCMR</b> ✅' : '<b>none</b> ⚠️ check the id'}`;
  // Names are free-form: anyone can call a token "PUSDTEST". Only the id is unique.
  html += d.trade.tokens.list.some(t => t.category === category)
    ? `\n🛡 On Minty's reviewed list ✅`
    : `\n⚠️ Not on Minty's reviewed list: names can be copied, check the id`;
  if (liquidity < 1_000_000n) html += `\n⚠️ Thin liquidity: small trades move the price a lot`;

  const kb: InlineKeyboard = [];
  if (!w) {
    kb.push([btn(`➕ Create ${WALLET_NOUN}`, 'w:n', 'success')], [btn('📊 Chart', 'c:1d')], navRow());
    return { html: `${html}\n\nCreate a ${WALLET_NOUN} to trade.`, keyboard: kb };
  }
  const v = walletVault(d, w);
  // Balance and coins in parallel (each is a chain read).
  const [b, coins] = await Promise.all([d.vault.balance(v).catch(() => null), d.trade.vaultCoins(v).catch(() => [] as Awaited<ReturnType<UiDeps["trade"]["vaultCoins"]>>)]);
  const held = b ? heldOf(b, category) : 0n;
  const heldValue = held ? BigInt(Math.floor(Number(held) * p.price)) : 0n;
  html += `\n\n💼 <b>${esc(w.label)}</b> ${b ? `${bchShort(b.sats)} ${U()}` : '?'} | <b>${fmtTokens(held, dec)}</b> ${esc(name)}${held ? ` ≈ ${bchShort(heldValue)} ${U()}${m.approx(heldValue)}` : ''}`;
  if (q) {
    const impact = ((q.priceAfter / q.priceBefore) - 1) * 100;
    html += `\n🔎 ${bchShort(QUICK_BUYS[1])} ${U()} → ≈ <b>${fmtTokens(q.out, dec)}</b> ${esc(name)} | impact <b>${impact.toFixed(1)}%</b>${impact >= 5 ? ' ⚠️' : ''}${q.venue ? `\n🧭 Route: ${esc(q.venue)}` : ''}${q.fee ? ` · Minty fee 1%` : ''}`;
  }
  // Buys spend BCH-only coins (a coin holds BCH + at most one token).
  const free = coins.filter(c => !c.token).reduce((t, c) => t + c.satoshis, 0n);
  if (b && b.sats > 0n && free < QUICK_BUYS[0] + 5_000n) {
    html += `\n⚠️ No free BCH in ${esc(w.label)} to buy with. Deposit to it to buy more.`;
  }
  html += `\n\nℹ️ <i>${d.autoRefreshMs ? `auto ${Math.round(d.autoRefreshMs / 1000)}s` : 'tap 🔄 to refresh'}</i> · one tap = trade${m.note()}`;

  // Buttons: trade first, then settings, then tools, then nav.
  kb.push([...QUICK_BUYS.map((sats, i) => btn(`🟢 ${bchShort(sats)}`, `t:q:${i}`, 'success')), btn('🟢 X', 't:x', 'success')]);
  if (held > 0n) {
    const max = Number(v.params.maxSellBps) / 100;
    const sells = [25, 50, 100].filter(x => x <= max);
    if (!sells.includes(max)) sells.push(max);
    kb.push([...sells.map(x => btn(`🔴 ${x}%`, `t:s:${x * 100}`, 'danger')), btn('🔴 X%', 't:sx', 'danger')]);
  }
  kb.push([btn(`📈 B Slip ${st.slippage_bps / 100}%`, 't:bs'), btn(`📉 S Slip ${st.sell_slippage_bps / 100}%`, 't:ss')]);
  kb.push([btn(`💼 ${w.label}${wallets.length > 1 ? ' ⇄' : ''}`, wallets.length > 1 ? 't:wc' : 'w'), btn('⏰ Orders', 'o'), btn('🔔 Alert', 'l:k:alert')]);
  kb.push([btn('📊 Chart', 'c:1d'), btn('🎯 Limit / TP / SL', 'l')]);
  kb.push(navRow());
  return { html, keyboard: kb };
}

/** "0.3%" when every pool charges the same, else "0.01-0.3%". Fees come from the pool scripts. */
function feeRange(fees: PoolFee[]): string {
  if (!fees.length) return '0.3%';
  const pcts = fees.map(f => f.pct);
  const fmt = (x: number) => `${+x.toFixed(3)}`;
  const lo = Math.min(...pcts), hi = Math.max(...pcts);
  return lo === hi ? `${fmt(lo)}%` : `${fmt(lo)}-${fmt(hi)}%`;
}

const RANGE_LABEL: Record<ChartRange, string> = { '1d': '24h', '7d': '7d', '30d': '30d' };
const isRange = (x: string | undefined): x is ChartRange => !!x && Object.hasOwn(CHART_RANGES, x);

/**
 * 📊 chart for one token: the picture plus a short caption (price now, change,
 * high/low over the range, in the user's currency). Null when the indexer has
 * no history for it. The live pool price closes the line so it matches the panel.
 */
async function chartView(d: UiDeps, userId: number, category: string, range: ChartRange): Promise<{ png: Uint8Array; caption: string; keyboard: InlineKeyboard } | null> {
  if (!d.trade.priceHistory) return null;
  const [hist, live, m, dec] = await Promise.all([
    d.trade.priceHistory(category, range).catch(() => []),
    d.trade.price(category, 'display').catch(() => null),
    moneyFor(d, userId),
    decOf(d, category),
  ]);
  const points = live ? [...hist, { t: Math.floor((d.now?.() ?? Date.now()) / 1000), p: live.price }] : hist;
  const st = chartStats(points);
  if (!st || hist.length < 2) return null;
  const px = (raw: number) => esc(m.pxShort(perWholeToken(raw, dec)));
  const pct = `${st.changePct > 0 ? '+' : ''}${st.changePct.toFixed(1)}%`;
  const caption = `${tokenEmoji(category)} <b>${esc(tokenLabel(d, category))}</b> · ${RANGE_LABEL[range]}\n`
    + `${px(st.last)} · <b>${st.changePct >= 0 ? '🟢' : '🔴'} ${pct}</b>\n`
    + `High ${px(st.high)} · Low ${px(st.low)}`;
  const keyboard: InlineKeyboard = [
    (Object.keys(CHART_RANGES) as ChartRange[]).map(r => btn(r === range ? `• ${RANGE_LABEL[r]}` : RANGE_LABEL[r], `c:${r}`)),
    [btn('✕ Close', 'c:x')],
  ];
  return { png: await chartPng(points), caption, keyboard };
}

async function limitScreen(d: UiDeps, userId: number): Promise<Screen> {
  const s = session(userId);
  if (!s.token) return homeScreen(d, userId);
  s.limit ??= { kind: 'dip', triggerPct: -10, amountSats: QUICK_BUYS[1], sellBps: 5000n };
  const L = s.limit;
  const [p, m, dec] = await Promise.all([d.trade.price(s.token.category), moneyFor(d, userId), decOf(d, s.token.category)]);
  const name = tokenLabel(d, s.token.category);
  if (!p) return { html: 'No pool for this token right now.', keyboard: [navRow()] };
  const trig = p.price * (1 + L.triggerPct / 100);
  const px = (raw: number) => m.px(perWholeToken(raw, dec));
  const sign = `${L.triggerPct > 0 ? '+' : ''}${L.triggerPct}%`;
  const title = L.kind === 'dip' ? '🟢 Buy the dip' : L.kind === 'tp' ? '💰 Take profit' : '🔔 Price alert';
  const what = L.kind === 'alert'
    ? `message you when ${esc(name)} ${L.triggerPct > 0 ? 'rises' : 'falls'} to <b>${px(trig)}</b> (${sign}). No trade.`
    : `${L.kind === 'dip' ? `buy <b>${bchShort(L.amountSats)} ${U()}</b> of ${esc(name)}` : `sell <b>${Number(L.sellBps) / 100}%</b> of your ${esc(name)}`} when the price ${L.kind === 'tp' ? 'rises' : 'falls'} to <b>${px(trig)}</b> (${sign}).`;
  const html = `<b>${title}</b> · ${esc(name)}\n💵 Price now <b>${px(p.price)}</b>\n\n${what[0].toUpperCase()}${what.slice(1)}\n\n${L.kind === 'alert' ? `⏱ Checked every 20 s · expires in ${ORDER_TTL_DAYS} days` : `🔒 On-chain: the ${L.kind === 'dip' ? 'BCH' : 'tokens'} move into the order now and stay locked until it fills or you cancel it (then back to your wallet). The contract only lets it fill at your price or better.\n⏱ Expires in ${ORDER_TTL_DAYS} days`}${m.note()}`;
  const kinds: Array<[LimitKind, string]> = [['dip', '🟢 Dip'], ['tp', '💰 TP'], ['alert', '🔔 Alert']];
  const kb: InlineKeyboard = [
    kinds.map(([k, label]) => btn(tick(L.kind === k, label), `l:k:${k}`, L.kind === k ? 'primary' : undefined)),
    [...TRIGGERS[L.kind].map((t, i) => btn(tick(L.triggerPct === t, `${t > 0 ? '+' : ''}${t}%`), `l:g:${i}`)), btn(TRIGGERS[L.kind].includes(L.triggerPct) ? '✏️ %' : `✅ ${sign} ✏️`, 'l:gx')],
  ];
  if (L.kind === 'dip') kb.push([...QUICK_BUYS.map((sats, i) => btn(tick(L.amountSats === sats, bchShort(sats)), `l:a:${i}`)), btn(QUICK_BUYS.includes(L.amountSats) ? '✏️ X' : `✅ ${bchShort(L.amountSats)} ✏️`, 'l:ax')]);
  if (L.kind === 'tp') kb.push([2500n, 5000n, 10000n].map(bps => btn(tick(L.sellBps === bps, `${Number(bps) / 100}%`), `l:s:${bps}`)));
  kb.push([btn(L.kind === 'alert' ? '🔔 Set alert' : '✅ Create order', 'l:c', 'success')]);
  kb.push([btn('⬅️', 't:r', 'primary'), btn('⏰ My orders', 'o'), btn('🗑', 'del', 'danger')]);
  return { html, keyboard: kb };
}

async function ordersScreen(d: UiDeps, userId: number): Promise<Screen> {
  const open = d.trade.orders.list(userId, 'open');
  const m = await moneyFor(d, userId);
  const wallets = new Map(d.wallets.list(userId).map(w => [w.id, w.label]));
  const odecs = await decMap(d, open.map(o => o.category));
  const lines = open.map(o => `${esc(orderLine(d.trade.tokens, o, m, odecs.get(o.category) ?? 0))}${o.wallet_id ? ` · ${esc(wallets.get(o.wallet_id) ?? '?')}` : ''}`);
  const kb: InlineKeyboard = [];
  for (let i = 0; i < open.length; i += 3) kb.push(open.slice(i, i + 3).map(o => btn(`✖ #${o.num}`, `o:c:${o.num}`)));
  if (open.length) kb.push([btn('✖ Cancel all', 'o:ca')]);
  kb.push(menuRow());
  return { html: `⏰ <b>Limit orders</b>\n\n${lines.length ? lines.join('\n') : 'No open orders. Open a token (paste its id) and tap ⏰ Limit / TP / SL.'}${m.note()}`, keyboard: kb };
}

async function walletsScreen(d: UiDeps, userId: number): Promise<Screen> {
  const wallets = d.wallets.list(userId);
  const active = d.wallets.active(userId);
  const kb: InlineKeyboard = [];
  for (let i = 0; i < wallets.length; i += 3) kb.push(wallets.slice(i, i + 3).map(w => btn(`${w.id === active?.id ? '🟢 ' : ''}${w.label}`, `w:i:${w.id}`)));
  kb.push([btn(`➕ New ${WALLET_NOUN}`, 'w:n')], menuRow());
  const m = await moneyFor(d, userId);
  const lines = await Promise.all(wallets.map(async w => {
    const v = walletVault(d, w);
    const b = await d.vault.balance(v).catch(() => null);
    const kind = w.preset === 'custom' ? '🛠 custom' : '⚡ default';
    return `${w.id === active?.id ? '🟢' : '⚪'} <b>${esc(w.label)}</b> · ${kind} · ${b ? `${bchShort(b.sats)} ${U()}${m.approx(b.sats)}` : '?'}`;
  }));
  return { html: `👛 <b>${WALLET_NOUN}s</b>\n\n${lines.join('\n') || 'None yet.'}\n\nTap one for details, deposit, withdraw or its rescue file.${m.note()}`, keyboard: kb };
}

async function walletDetailScreen(d: UiDeps, userId: number, id: number): Promise<Screen> {
  const w = d.wallets.get(userId, id);
  if (!w) return walletsScreen(d, userId);
  const v = walletVault(d, w);
  const active = d.wallets.active(userId)?.id === w.id;
  const [b, budget, m] = await Promise.all([d.vault.balance(v).catch(() => null), d.vault.budget(v).catch(() => null), moneyFor(d, userId)]);
  const g = guardrailLines(v.params);
  const left = budget ? `\nLeft today: ${bchShort(budget.sats)} ${U()}, ${budget.trades} trades` : '';
  const pnl = d.vault.pnl ? await d.vault.pnl(d.vault.address(v)).catch(() => null) : null;
  const sgn = (x: bigint) => `${x > 0n ? '+' : x < 0n ? '−' : ''}${bchShort(x < 0n ? -x : x)}`;
  const pnlLine = pnl && pnl.trades > 0
    ? `\n📈 PnL: <b>${sgn(pnl.realizedSats + pnl.unrealizedSats)} ${U()}</b>${m.approx(pnl.realizedSats + pnl.unrealizedSats)} (${sgn(pnl.realizedSats)} realized, ${sgn(pnl.unrealizedSats)} open) · ${pnl.trades} trades, ${bchShort(pnl.volumeSats)} ${U()} volume`
    : '';
  const html = `👛 <b>${esc(w.label)}</b>${active ? ' 🟢 active' : ''}\n<code>${esc(d.vault.address(v))}</code>\n\nBalance: ${b ? `${bchShort(b.sats)} ${U()}${m.approx(b.sats)}${b.tokens.length ? ` + ${b.tokens.length} token(s)` : ''}` : '?'}${pnlLine}\nWithdrawals always go to:\n<code>${esc(w.withdraw_address)}</code>\n\n<b>Guardrails</b> (on-chain, fixed)\n${g}${left}${m.note()}`;
  const kb: InlineKeyboard = [
    [...(active ? [] : [btn('🟢 Make active', `w:a:${w.id}`)]), btn('📥 Deposit', `d:${w.id}`), btn('📤 Withdraw', `x:${w.id}`)],
    [btn('📈 PnL', `n:${w.id}`), btn('📄 Rescue file', `w:f:${w.id}`), ...(b && b.utxoCount === 0 ? [btn('🗄 Archive', `w:z:${w.id}`)] : [])],
    [btn('← Wallets', 'w'), btn('⌂ Menu', 'h')],
  ];
  return { html, keyboard: kb };
}

function newWalletScreen(d: UiDeps, userId: number): Screen {
  const s = session(userId);
  const draft = s.draft;
  if (!draft || draft.step === 'choose') {
    return {
      html: `➕ <b>New ${WALLET_NOUN}</b>\n\nChoose how it's set up. The guardrails are written into the wallet on-chain and can't be changed later (make another wallet any time).\n\n⚡ <b>Default</b> (recommended): maximum convenience.\n${guardrailLines(DEFAULT_GUARDRAILS)}\n\n🛠 <b>Custom</b>: pick each guardrail yourself.`,
      keyboard: [[btn('⚡ Default', 'w:nd'), btn('🛠 Custom', 'w:nc')], [btn('✖ Cancel', 'w')]],
    };
  }
  if (draft.step === 'custom') {
    const g = draft.g;
    const invalid = validateGuardrails(g);
    return {
      html: `🛠 <b>Custom ${WALLET_NOUN}</b>\n\n${guardrailLines(g)}${invalid ? `\n\n⚠️ ${esc(invalid)}` : ''}\n\nThese bound what Minty's trading key could ever do with this wallet. Withdrawals are never limited.`,
      keyboard: [
        [btn('Tokens:', 'noop'), ...CUSTOM_CHOICES.tokens.map(v => btn(tick(g.allowAnyToken === v, v ? 'Any' : 'Top list'), `w:c:t:${v ? 1 : 0}`))],
        [btn('Daily:', 'noop'), ...CUSTOM_CHOICES.daily.map((v, i) => btn(tick(g.maxLossPerWindowSats === v, bchShort(v)), `w:c:d:${i}`))],
        [btn('Per trade:', 'noop'), ...CUSTOM_CHOICES.perTrade.map((v, i) => btn(tick(g.maxTradeLossSats === v, bchShort(v)), `w:c:p:${i}`))],
        [btn('Max sell:', 'noop'), ...CUSTOM_CHOICES.sell.map((v, i) => btn(tick(g.maxSellBps === v, `${Number(v) / 100}%`), `w:c:s:${i}`))],
        [btn('Trades/day:', 'noop'), ...CUSTOM_CHOICES.trades.map((v, i) => btn(tick(g.maxTradesPerWindow === v, String(v)), `w:c:n:${i}`))],
        [btn(invalid ? '⚠️ Fix the guardrails first' : '✅ Continue', invalid ? 'noop' : 'w:cc'), btn('✖ Cancel', 'w')],
      ],
    };
  }
  const saved = d.wallets.settings(userId).withdraw_address;
  return {
    html: `📤 <b>Withdrawal address</b>\n\nThe one address this wallet can ever pay out to. It's permanent.${saved ? `\n\nUse your saved address?\n<code>${esc(saved)}</code>` : `\n\nTap ✏️ and send your ${net().addrNoun} address (${PFX()}:...).`}`,
    keyboard: [[...(saved ? [btn('✅ Use this address', 'w:u')] : []), btn('✏️ Enter address', 'w:e')], [btn('✖ Cancel', 'w')]],
  };
}

async function depositScreen(d: UiDeps, userId: number, walletId?: number): Promise<Screen> {
  const w = (walletId ? d.wallets.get(userId, walletId) : null) ?? d.wallets.active(userId);
  if (!w) return homeScreen(d, userId);
  const v = walletVault(d, w);
  const b = await d.vault.balance(v).catch(() => null);
  const others = d.wallets.list(userId).filter(x => x.id !== w.id).slice(0, 3);
  return {
    html: `📥 <b>Deposit to ${esc(w.label)}</b>\n\nSend ${net().testCoins ? `chipnet ${U()} (test coins only)` : U()} to:\n<code>${esc(d.vault.address(v))}</code>\n\nBalance now: ${b ? `${bchShort(b.sats)} ${U()}` : '?'} (includes unconfirmed). You can trade it right away.`,
    keyboard: [...(others.length ? [others.map(x => btn(x.label, `d:${x.id}`))] : []), [btn('↻ Check balance', `d:${w.id}`), btn('⌂ Menu', 'h')]],
  };
}

async function withdrawScreen(d: UiDeps, userId: number, walletId?: number): Promise<Screen> {
  const s = session(userId);
  const w = (walletId ? d.wallets.get(userId, walletId) : null) ?? (s.withdrawWalletId ? d.wallets.get(userId, s.withdrawWalletId) : null) ?? d.wallets.active(userId);
  if (!w) return homeScreen(d, userId);
  s.withdrawWalletId = w.id;
  const v = walletVault(d, w);
  const b = await d.vault.balance(v);
  const others = d.wallets.list(userId).filter(x => x.id !== w.id).slice(0, 3);
  const decs = await decMap(d, b.tokens.map(t => t.category));
  const toks = b.tokens.map(t => `\n• ${t.nft ? fmtInt(t.amount) : fmtTokens(t.amount, decs.get(t.category) ?? 0)} ${esc(tokenLabel(d, t.category))}`).join('');
  const fungible = b.tokens.filter(t => !t.nft && t.amount > 0n).slice(0, 4);
  s.withdrawTokens = fungible.map(t => t.category);
  const some = !!d.vault.withdrawSome && b.utxoCount > 0;
  return {
    html: `📤 <b>Withdraw from ${esc(w.label)}</b>\n\n${b.utxoCount === 0 ? 'Nothing to withdraw.' : `Holdings:\n• ${bchShort(b.sats)} ${U()}${toks}\n\nWithdrawals only ever go to <code>${esc(w.withdraw_address)}</code>.${some ? ' Take everything, or just an amount (the rest stays in the wallet).' : ''}`}\n\n"Withdraw all" needs no key: it works even if Minty is offline (rescue file in 👛 Wallets).`,
    keyboard: [
      ...(others.length ? [others.map(x => btn(x.label, `x:${x.id}`))] : []),
      ...(b.utxoCount ? [[btn(`✅ Withdraw all to ${shortAddr(w.withdraw_address)}`, 'x:go')]] : []),
      ...(some ? [[btn(`💸 Some ${U()}…`, 'x:s'), ...fungible.slice(0, 1).map((t, i) => btn(`🪙 Some ${tokenLabel(d, t.category)}…`, `x:t:${i}`))]] : []),
      ...(some && fungible.length > 1 ? [fungible.slice(1).map((t, i) => btn(`🪙 Some ${tokenLabel(d, t.category)}…`, `x:t:${i + 1}`))] : []),
      menuRow(),
    ],
  };
}

function settingsScreen(d: UiDeps, userId: number): Screen {
  const st = d.wallets.settings(userId);
  const cur = isCurrency(st.currency) ? st.currency : 'BCH';
  const curRows: InlineKeyboard = [];
  for (let i = 0; i < CURRENCIES.length; i += 5) curRows.push(CURRENCIES.slice(i, i + 5).map(c => btn(tick(cur === c.code, c.label), `g:c:${c.code}`)));
  return {
    html: `⚙️ <b>Settings</b>\n\nSlippage: <b>${st.slippage_bps / 100}%</b> (buys and sells fail rather than fill worse than this)\nSaved withdrawal address: ${st.withdraw_address ? `<code>${esc(st.withdraw_address)}</code>` : 'none'} (used as the default for new wallets)\n\n💱 Show prices in: <b>${cur}</b>\n<i>Display only: orders and trades always run in BCH, so a trigger never moves with exchange rates.${d.network !== 'mainnet' && cur !== 'BCH' ? ' On this test network, values use the mainnet BCH rate.' : ''}</i>`,
    keyboard: [SLIPPAGES.map(bps => btn(tick(st.slippage_bps === bps, `${bps / 100}%`), `g:s:${bps}`)), ...curRows, menuRow()],
  };
}

// ---------- actions ----------

async function render(d: UiDeps, userId: number, chatId: number, screen: Screen, messageId?: number) {
  const s = session(userId);
  if (messageId) {
    await d.io.edit(chatId, messageId, screen.html, { keyboard: screen.keyboard });
    s.panel = { chatId, messageId };
  } else {
    const m = await d.io.send(chatId, screen.html, { keyboard: screen.keyboard });
    s.panel = { chatId, messageId: m.message_id };
  }
}

/**
 * Asks for a typed answer. `_example` is kept for call sites but no longer sent as
 * Telegram's grey input hint: clients keep showing that hint after the answer
 * (seen live 2026-11-21, even with the question deleted). The question text has the example.
 */
async function prompt(d: UiDeps, userId: number, chatId: number, kind: PendingKind, text: string, _example: string) {
  const s = session(userId);
  s.pending = { kind, expires: (d.now?.() ?? Date.now()) + PENDING_MS };
  const m = await d.io.send(chatId, text, { forceReply: { placeholder: '' } });
  if (s.pending?.kind === kind) s.pending.promptId = m.message_id;
}

function tokenWallet(d: UiDeps, userId: number): TelegramWalletRow | null {
  const s = session(userId);
  return (s.token?.walletId ? d.wallets.get(userId, s.token.walletId) : null) ?? d.wallets.active(userId);
}

/** Runs a market buy/sell from the token panel. Returns the user-facing result line. */
async function marketTrade(d: UiDeps, userId: number, side: 'buy' | 'sell', amount: bigint): Promise<string> {
  const s = session(userId);
  const w = tokenWallet(d, userId);
  if (!w || !s.token) return 'No wallet selected.';
  if (!d.trade.signer) return 'Trading is not switched on (no signer).';
  const v = walletVault(d, w);
  const category = s.token.category;
  const p = await d.trade.price(category, 'fresh');
  if (!p) return 'No pool for this token right now (Cauldron or Guanaco).';
  const st = d.wallets.settings(userId);
  const slip = side === 'buy' ? st.slippage_bps : st.sell_slippage_bps;
  let req: TradeRequest;
  if (side === 'buy') {
    if (amount + 3_000n > v.params.maxTradeLossSats) return `That's over ${w.label}'s max per trade (${bchShort(v.params.maxTradeLossSats - 3_000n)} ${U()} incl. fees).`;
    const q = d.trade.quote(p.pools ?? p.pool, 'buy', amount);
    req = { vault: v.json, side, category, amount: amount.toString(), minOut: ((q.out * BigInt(10_000 - slip)) / 10_000n).toString() };
  } else {
    if (amount > v.params.maxSellBps) return `${w.label} sells at most ${Number(v.params.maxSellBps) / 100}% per trade.`;
    // A % sell covers every coin holding the token; quote it exactly as the signer plans it
    // (same coin split, a miner fee per tx), or a small sell fails its own slippage floor.
    const sq = sellQuote(p.pools ?? p.pool, tokenCoins(await d.trade.vaultCoins(v), category), amount, v.params.maxSellBps);
    if (!sq) return `${w.label} holds none of this token.`;
    if (sq.out <= 0n) return `Selling ${fmtTokens(sq.tokens, await decOf(d, category))} would not cover the network fee. Try a bigger %.`;
    req = { vault: v.json, side, category, amount: amount.toString(), amountKind: 'bps', minOut: ((sq.out * BigInt(10_000 - slip)) / 10_000n).toString() };
  }
  const r = await d.trade.signer.trade(req);
  if (!r.ok) return `❌ Not traded: ${esc(explainFailure(r))}`;
  const name = esc(tokenLabel(d, category));
  const [m, dec] = await Promise.all([moneyFor(d, userId), decOf(d, category)]);
  const forSats = `${bchShort(BigInt(r.sats))} ${U()}${m.approx(BigInt(r.sats))}`;
  return `✅ ${r.side === 'buy' ? `Bought <b>${fmtTokens(BigInt(r.tokens), dec)}</b> ${name} for ${forSats}` : `Sold <b>${fmtTokens(BigInt(r.tokens), dec)}</b> ${name} for ${forSats}`} · ${esc(w.label)}\n${r.venues?.length ? `🧭 via ${esc(r.venues.join(' + '))}${r.txids && r.txids.length > 1 ? ` (${r.txids.length} txs)` : ''}\n` : ''}${r.partial ? '⚠️ Partly filled, the rest was not traded.\n' : ''}Fee ${r.minerFee} sats network${r.platformFee && r.platformFee !== '0' ? ` + ${r.platformFee} Minty (1%)` : ''}${r.protocolFee && r.protocolFee !== '0' ? ` + ${r.protocolFee} DEX` : ''} · price ${fmtPrice(perWholeToken(r.priceBefore, dec))} → ${fmtPrice(perWholeToken(r.priceAfter, dec))}${r.budgetSpent ? `\nBudget used today: ${bchShort(BigInt(r.budgetSpent))} ${U()}, ${r.budgetTrades} trades` : ''}\n<a href="${EXPLORER()}${r.txid}">View transaction</a>`;
}

/** "0.005", "50%" (of free BCH / of the token held) or a token count -> a partial withdrawal. */
async function withdrawSomeFromText(d: UiDeps, userId: number, chatId: number, kind: 'withdrawSats' | 'withdrawTokens', text: string): Promise<void> {
  const s = session(userId);
  const w = s.withdrawWalletId ? d.wallets.get(userId, s.withdrawWalletId) : null;
  if (!w || !d.vault.withdrawSome) { await render(d, userId, chatId, await homeScreen(d, userId)); return; }
  const v = walletVault(d, w);
  const coins = await d.trade.vaultCoins(v).catch(() => []);
  const pct = /%\s*$/.test(text) ? parsePercent(text) : null;
  let what: { sats: bigint } | { category: string; tokens: bigint };
  let label: string;
  if (kind === 'withdrawSats') {
    const free = coins.filter(c => !c.token).reduce((t, c) => t + c.satoshis, 0n);
    const sats = pct ? (free * pct) / 10_000n : parseBchAmount(text);
    if (!sats || sats <= 0n) { await d.io.send(chatId, '⚠️ Send an amount like 0.005 or a percent like 50%'); return; }
    what = { sats };
    label = `${bchShort(sats)} ${U()}`;
  } else {
    const cat = s.withdrawCategory;
    if (!cat) return;
    const held = coins.filter(c => c.token?.category === cat && !c.token.nft).reduce((t, c) => t + c.token!.amount, 0n);
    // Typed in whole tokens (31,276.53 MINTY), sent in raw units.
    const dec = await decOf(d, cat);
    const n = pct ? (held * pct) / 10_000n : (parseTokenAmount(text, dec) ?? 0n);
    if (n <= 0n) { await d.io.send(chatId, `⚠️ Send a number of tokens${dec ? ` (up to ${dec} decimals)` : ''} or a percent like 25%`); return; }
    what = { category: cat, tokens: n };
    label = `${fmtTokens(n, dec)} ${esc(tokenLabel(d, cat))}`;
  }
  const wait = await d.io.send(chatId, `⏳ Withdrawing ${label} to <code>${esc(w.withdraw_address)}</code>…`);
  const r = await d.vault.withdrawSome(v, what);
  const msg = r.ok
    ? `✅ Sent ${'category' in what ? `${label} (+${bchShort(BigInt(r.sentSats))} ${U()} carried with them)` : `${bchShort(BigInt(r.sentSats))} ${U()}`} to <code>${esc(w.withdraw_address)}</code>. The rest stays in ${esc(w.label)}.\nNetwork fee ${r.fee} sats · <a href="${EXPLORER()}${r.txid}">View transaction</a>`
    : `❌ Not withdrawn: ${esc(r.message)}`;
  await d.io.edit(chatId, wait.message_id, msg);
  await render(d, userId, chatId, await withdrawScreen(d, userId, w.id));
}

async function createWallet(d: UiDeps, userId: number, chatId: number, address: string): Promise<void> {
  const s = session(userId);
  const draft = s.draft;
  if (!draft) return;
  const check = d.vault.parseAddress(address);
  if (!check.ok) {
    await d.io.send(chatId, check.reason === 'mainnet' || check.reason === 'chipnet' ? `⚠️ That's a ${check.reason} address. This bot runs on ${net().network}: use a ${PFX()}: address.` : `⚠️ That isn't a valid ${net().addrNoun} address.`);
    await prompt(d, userId, chatId, 'withdrawAddress', `Send your ${net().addrNoun} withdrawal address (${PFX()}:...)`, `${PFX()}:...`);
    return;
  }
  const withdrawAddress = address.includes(':') ? address.trim().toLowerCase() : `${PFX()}:${address.trim().toLowerCase()}`;
  const wait = await d.io.send(chatId, `⏳ Creating your ${WALLET_NOUN} on-chain…`);
  let v: Wallet;
  let genesisTxid: string | undefined;
  try {
    const made = await d.vault.create(check.lockingBytecode, draft.g);
    if ('vault' in made) { v = made.vault; genesisTxid = made.genesisTxid; } else v = made;
  } catch (err) {
    console.error('[ui] wallet create failed:', err);
    await d.io.edit(chatId, wait.message_id, `❌ Couldn't create the wallet right now. Try again in a minute.`);
    return;
  }
  const json = d.vault.toJson(v);
  const w = d.wallets.add({ user_id: userId, network: d.network, withdraw_address: withdrawAddress, vault_address: d.vault.address(v), params_json: JSON.stringify(json), preset: draft.preset });
  s.draft = undefined;
  await d.io.edit(chatId, wait.message_id, `✅ <b>${esc(w.label)}</b> is ready and active.\n<code>${esc(w.vault_address)}</code>\n\nI'm sending its rescue file: with it, anyone can withdraw your funds to your address without Minty. Nothing secret in it.`);
  // The wallet exists now: a failed or slow rescue-file upload must not stop the
  // flow (Telegram can time out an upload that still arrives). The file can be
  // fetched again any time from 👛 Wallets.
  try {
    await d.io.sendDocument(chatId, `${w.label}-rescue.json`, rescueText(d, w, v, genesisTxid), `${w.label} rescue file: get your funds out without Minty. Keep it.`);
  } catch (err) {
    console.error('[ui] rescue file upload failed:', err);
    await d.io.send(chatId, `⚠️ The rescue file may not have arrived. You can get it any time from 👛 Wallets → ${esc(w.label)}.`).catch(() => undefined);
  }
  // Straight to the main panel: balance, address to fund, and every action.
  await render(d, userId, chatId, await homeScreen(d, userId));
}

async function createOrder(d: UiDeps, userId: number, chatId: number): Promise<string> {
  const s = session(userId);
  if (!s.token || !s.limit) return 'Nothing to create.';
  const w = tokenWallet(d, userId);
  if (!w) return 'No wallet.';
  if (d.trade.orders.list(userId, 'open').length >= MAX_OPEN_ORDERS) return `You have ${MAX_OPEN_ORDERS} open orders, the maximum.`;
  const p = await d.trade.price(s.token.category, 'fresh');
  if (!p) return 'No pool for this token right now.';
  const v = walletVault(d, w);
  const L = s.limit;
  if (L.kind === 'dip' && L.amountSats + 3_000n > v.params.maxTradeLossSats) return `Over ${w.label}'s max per trade.`;
  if (L.kind === 'tp' && L.sellBps > v.params.maxSellBps) return `${w.label} sells at most ${Number(v.params.maxSellBps) / 100}% per trade.`;
  const trigger = p.price * (1 + L.triggerPct / 100);
  // Limit buys and take-profits go on-chain first (funds into an order coin); only then is the order recorded.
  let onchain: string | null = null;
  if (L.kind !== 'alert') {
    const r = await placeOnchainOrder(d.trade, v, L.kind === 'dip' ? 'buy' : 'sell', s.token.category, L.kind === 'dip' ? L.amountSats : L.sellBps, trigger);
    if (!r.ok) return `❌ Not placed: ${esc(r.message)}`;
    onchain = JSON.stringify(r.coins);
  }
  // Alerts are orders that never trade: side/amount unused, the watcher only messages.
  const id = d.trade.orders.create({
    user_id: userId, chat_id: chatId, wallet_id: w.id,
    side: L.kind === 'dip' || L.kind === 'alert' ? 'buy' : 'sell', category: s.token.category,
    amount: (L.kind === 'dip' ? L.amountSats : L.kind === 'alert' ? 0n : L.sellBps).toString(),
    trigger_price: trigger, direction: L.kind === 'tp' || (L.kind === 'alert' && L.triggerPct > 0) ? 'above' : 'below', ref_price: p.price,
    slippage_bps: L.kind === 'alert' ? DEFAULT_SLIPPAGE_BPS : 0, kind: L.kind, onchain,
    expires_at: new Date((d.now?.() ?? Date.now()) + ORDER_TTL_DAYS * 86_400_000).toISOString(),
  });
  const [m, dec] = await Promise.all([moneyFor(d, userId), decOf(d, s.token.category)]);
  return L.kind === 'alert'
    ? `✅ Alert #${id} set at ${esc(m.px(perWholeToken(trigger, dec)))} (${L.triggerPct > 0 ? '+' : ''}${L.triggerPct}%).`
    : `✅ Order #${id} placed on-chain: ${L.kind === 'dip' ? 'buy' : 'sell'} at ${esc(m.px(perWholeToken(trigger, dec)))} (${L.triggerPct > 0 ? '+' : ''}${L.triggerPct}%). Its ${L.kind === 'dip' ? 'BCH is' : 'tokens are'} locked in the order until it fills or you cancel it.`;
}

/**
 * One-tap trade: run it, post the result, then replace the dashboard with a
 * fresh one below the result (so the live panel is always the latest message).
 */
async function tradeAndRefresh(d: UiDeps, userId: number, chatId: number, side: 'buy' | 'sell', amount: bigint, oldPanelId?: number) {
  const result = await marketTrade(d, userId, side, amount);
  if (oldPanelId) await d.io.remove?.(chatId, oldPanelId);
  await d.io.send(chatId, result);
  await render(d, userId, chatId, await tokenScreen(d, userId));
  startAutoRefresh(d, userId);
}

// Auto-refresh: re-render the latest token dashboard every few seconds for a
// few minutes, while it is still the user's current panel. Stops on 🗑, on
// opening another screen, or after AUTO_REFRESH_TICKS.
const refreshers = new Map<number, ReturnType<typeof setInterval>>();
function stopAutoRefresh(userId: number) {
  const t = refreshers.get(userId);
  if (t) { clearInterval(t); refreshers.delete(userId); }
}
function startAutoRefresh(d: UiDeps, userId: number) {
  stopAutoRefresh(userId);
  if (!d.autoRefreshMs) return;
  const s = session(userId);
  const panel = s.panel;
  const category = s.token?.category;
  if (!panel || !category) return;
  let ticks = 0;
  let busy = false; // a slow read must not stack refreshes on top of each other
  const t = setInterval(() => {
    if (busy) return;
    ticks++;
    const cur = session(userId);
    if (ticks > AUTO_REFRESH_TICKS || cur.panel?.messageId !== panel.messageId || cur.token?.category !== category || cur.pending) {
      stopAutoRefresh(userId);
      return;
    }
    busy = true;
    tokenScreen(d, userId)
      .then(sc => d.io.edit(panel.chatId, panel.messageId, sc.html, { keyboard: sc.keyboard }))
      .catch(() => stopAutoRefresh(userId))
      .finally(() => { busy = false; });
  }, d.autoRefreshMs);
  t.unref?.();
  refreshers.set(userId, t);
}

export async function openTokenPanel(d: UiDeps, userId: number, chatId: number, category: string, messageId?: number) {
  const s = session(userId);
  s.token = { category, amountSats: QUICK_BUYS[1], walletId: null };
  s.limit = undefined;
  await render(d, userId, chatId, await tokenScreen(d, userId), messageId);
  startAutoRefresh(d, userId);
}

// ---------- entry points ----------

// Taps that only open or redraw a screen (no toast, no alert) are acknowledged
// as soon as they arrive, before they wait in the user's queue and before the
// screen is built (chain reads): the button's spinner stops at once.
const earlyAcked = new Set<string>();
const QUICK_ACK = /^(h|b|s|w|noop|n(:\d{1,9})?|d(:\d{1,9})?|p(:\d{1,3})?|o|t:(o|r|bs|ss)(:\d{1,3})?|l(:(k|g|a|s)(:[a-z0-9]{1,8})?)?)$/;
export function ackTapEarly(d: UiDeps, q: TgCallbackQuery): void {
  if (!QUICK_ACK.test(q.data ?? '')) return;
  earlyAcked.add(q.id);
  setTimeout(() => earlyAcked.delete(q.id), 10 * 60_000).unref?.();
  void d.io.answer(q.id).catch(() => undefined);
}

/** A button was tapped. */
export async function handleUiCallback(d: UiDeps, q: TgCallbackQuery): Promise<void> {
  const userId = q.from.id;
  const msg = q.message;
  const data = q.data ?? '';
  // Taps acknowledged early (ackTapEarly) are not answered twice.
  const answer = (text?: string, al?: boolean): Promise<void> => (earlyAcked.delete(q.id) ? Promise.resolve() : d.io.answer(q.id, text, al));
  if (!msg || msg.chat.type !== 'private') { await answer(); return; }
  const chatId = msg.chat.id;
  const mid = msg.message_id;
  const s = session(userId);
  // Callback data is attacker-controlled (a modified client can send anything):
  // cap its size, rate-limit taps, and validate every value below.
  if (data.length > 64 || !rateOk(userId, d.now?.() ?? Date.now())) { await answer('Slow down a little 🙂'); return; }
  const [a, b, c] = data.split(':');
  // Any screen other than the token dashboard stops its auto-refresh (it edits the same message).
  if (a !== 't' && a !== 'c') stopAutoRefresh(userId); // a chart is its own message
  let toast: string | undefined;
  let alert = false;

  const show = async (screen: Screen | Promise<Screen>) => render(d, userId, chatId, await screen, mid);

  switch (a) {
    case 'noop': break;
    case 'h': await show(homeScreen(d, userId)); break;
    case 'b': await show(buyPickScreen(d, userId)); break;
    case 's': await show(positionsScreen(d, userId, true)); break;
    case 'p': {
      if (b === undefined) { await show(positionsScreen(d, userId)); break; }
      const cat = s.positions?.[Number(b)];
      if (cat) await openTokenPanel(d, userId, chatId, cat, mid); else await show(homeScreen(d, userId));
      break;
    }
    case 'o':
      if (b === 'c') toast = d.trade.orders.cancel(userId, Number(c)) ? `Order #${c} cancelled` : 'Already closed';
      if (b === 'ca') toast = `Cancelled ${d.trade.orders.cancel(userId, null)} order(s)`;
      await show(ordersScreen(d, userId));
      break;
    case 'd': await show(depositScreen(d, userId, b ? Number(b) : undefined)); break;
    case 'n': await show(pnlScreen(d, userId, b ? Number(b) : undefined)); break;
    case 'x': {
      if (b === 'go') {
        const w = s.withdrawWalletId ? d.wallets.get(userId, s.withdrawWalletId) : null;
        if (!w) { await show(homeScreen(d, userId)); break; }
        await answer('Withdrawing…');
        try {
          const txids = await d.vault.withdrawAll(walletVault(d, w));
          await d.io.send(chatId, txids.length ? `✅ Sent everything in ${esc(w.label)} to <code>${esc(w.withdraw_address)}</code>\n${txids.map(t => `<a href="${EXPLORER()}${t}">View transaction</a>`).join('\n')}` : 'Nothing to withdraw.');
        } catch (err) {
          console.error('[ui] withdraw failed:', err);
          await d.io.send(chatId, /too small/.test(String(err)) ? '❌ A coin is too small to withdraw on its own after the fee. Deposit a little more and retry.' : `❌ Withdraw failed, the ${net().network} node may be busy. Try again in a minute.`);
        }
        await show(withdrawScreen(d, userId, w.id));
        return;
      }
      if (b === 's') {
        await answer();
        await prompt(d, userId, chatId, 'withdrawSats', `How much ${U()} to withdraw? An amount (e.g. 0.005) or a % of the free BCH (e.g. 50%)`, '0.005');
        return;
      }
      if (b === 't') {
        const cat = s.withdrawTokens?.[Number(c)];
        if (!cat) { await show(withdrawScreen(d, userId)); break; }
        s.withdrawCategory = cat;
        await answer();
        await prompt(d, userId, chatId, 'withdrawTokens', `How much ${tokenLabel(d, cat)} to withdraw? A number of tokens or a % (e.g. 25%)`, '25%');
        return;
      }
      await show(withdrawScreen(d, userId, b ? Number(b) : undefined));
      break;
    }
    case 'g':
      if (b === 's' && SLIPPAGES.includes(Number(c))) d.wallets.updateSettings(userId, { slippage_bps: Number(c) });
      if (b === 'c' && isCurrency(c)) d.wallets.updateSettings(userId, { currency: c });
      await show(settingsScreen(d, userId));
      break;
    case 'w': {
      if (b === undefined) { s.draft = undefined; await show(walletsScreen(d, userId)); break; }
      if (b === 'i') { await show(walletDetailScreen(d, userId, Number(c))); break; }
      if (b === 'a') {
        const target = d.wallets.get(userId, Number(c)); // only the user's own wallets
        if (target) { d.wallets.updateSettings(userId, { active_wallet_id: target.id }); toast = 'Active wallet changed'; }
        await show(walletDetailScreen(d, userId, Number(c)));
        break;
      }
      if (b === 'f') {
        const w = d.wallets.get(userId, Number(c));
        if (w) await d.io.sendDocument(chatId, `${w.label}-rescue.json`, rescueText(d, w, walletVault(d, w)), `${w.label} rescue file: get your funds out without Minty. Keep it.`);
        toast = 'Rescue file sent';
        break;
      }
      if (b === 'z') {
        const w = d.wallets.get(userId, Number(c));
        if (w) {
          const bal = await d.vault.balance(walletVault(d, w));
          // Order coins are not in the wallet's balance: archiving with any left would strand them (the watcher skips archived wallets).
          const f = d.wallets.orderFunds(userId, w.id);
          if (f.open) { toast = 'Cancel its open orders first, then withdraw'; alert = true; }
          else if (f.returning) { toast = 'Funds from cancelled orders are still coming back. Try again in a minute.'; alert = true; }
          else if (bal.utxoCount > 0) { toast = 'Withdraw everything first'; alert = true; }
          else if (d.wallets.archive(userId, w.id)) toast = `${w.label} archived`;
          else { toast = 'Funds are still in orders'; alert = true; }
        }
        await show(walletsScreen(d, userId));
        break;
      }
      if (b === 'n') { s.draft = { preset: 'default', g: { ...DEFAULT_GUARDRAILS }, step: 'choose' }; await show(newWalletScreen(d, userId)); break; }
      if (b === 'nd') { s.draft = { preset: 'default', g: { ...DEFAULT_GUARDRAILS }, step: 'address' }; await show(newWalletScreen(d, userId)); break; }
      if (b === 'nc') { s.draft = { preset: 'custom', g: { ...DEFAULT_GUARDRAILS, allowAnyToken: false, maxSellBps: 5000n }, step: 'custom' }; await show(newWalletScreen(d, userId)); break; }
      if (b === 'c' && s.draft) {
        const i = Number(data.split(':')[3]);
        const g = s.draft.g;
        if (c === 't') g.allowAnyToken = data.split(':')[3] === '1';
        if (c === 'd') g.maxLossPerWindowSats = CUSTOM_CHOICES.daily[i] ?? g.maxLossPerWindowSats;
        if (c === 'p') g.maxTradeLossSats = CUSTOM_CHOICES.perTrade[i] ?? g.maxTradeLossSats;
        if (c === 's') g.maxSellBps = CUSTOM_CHOICES.sell[i] ?? g.maxSellBps;
        if (c === 'n') g.maxTradesPerWindow = CUSTOM_CHOICES.trades[i] ?? g.maxTradesPerWindow;
        await show(newWalletScreen(d, userId));
        break;
      }
      if (b === 'cc' && s.draft) { s.draft.step = 'address'; await show(newWalletScreen(d, userId)); break; }
      if (b === 'u' && s.draft) {
        const saved = d.wallets.settings(userId).withdraw_address;
        await answer('Creating…');
        if (saved) await createWallet(d, userId, chatId, saved);
        return;
      }
      if (b === 'e' && s.draft) { await answer(); await prompt(d, userId, chatId, 'withdrawAddress', `Send the ${net().addrNoun} address withdrawals should always go to (${PFX()}:...)`, `${PFX()}:...`); return; }
      await show(walletsScreen(d, userId));
      break;
    }
    case 't': {
      if (b === 'o') {
        const t = d.trade.tokens.list[Number(c)];
        if (t) await openTokenPanel(d, userId, chatId, t.category, mid); else await show(homeScreen(d, userId));
        break;
      }
      if (!s.token) { await show(homeScreen(d, userId)); break; }
      if (b === 'r') startAutoRefresh(d, userId);
      if (b === 'wc') {
        const ws = d.wallets.list(userId);
        const cur = tokenWallet(d, userId);
        const next = ws[(ws.findIndex(x => x.id === cur?.id) + 1) % ws.length];
        if (next) { s.token.walletId = next.id; toast = `Trading from ${next.label}`; }
      }
      if (b === 'bs') { const st = d.wallets.settings(userId); d.wallets.updateSettings(userId, { slippage_bps: cycle(SLIPPAGES, st.slippage_bps) }); }
      if (b === 'ss') { const st = d.wallets.settings(userId); d.wallets.updateSettings(userId, { sell_slippage_bps: cycle(SLIPPAGES, st.sell_slippage_bps) }); }
      if (b === 'x') { await answer(); await prompt(d, userId, chatId, 'buyAmount', `🟢 How much ${U()} to buy? (e.g. 0.002)`, '0.002'); return; }
      if (b === 'sx') { await answer(); await prompt(d, userId, chatId, 'sellPct', '🔴 What % of your holding to sell? (e.g. 33)', '33'); return; }
      if (b === 'q' || b === 's') {
        const side = b === 'q' ? 'buy' : 'sell';
        // Fat-finger guard: a buy moving the price > HIGH_IMPACT_PCT needs a second tap within 30 s.
        if (side === 'buy' && QUICK_BUYS[Number(c)] !== undefined) {
          const p = await d.trade.price(s.token.category);
          const qt = p ? (() => { try { return d.trade.quote(p.pools ?? p.pool, 'buy', QUICK_BUYS[Number(c)]); } catch { return null; } })() : null;
          const impact = qt ? ((qt.priceAfter / qt.priceBefore) - 1) * 100 : 0;
          const now = d.now?.() ?? Date.now();
          if (impact > HIGH_IMPACT_PCT && !(s.confirmBuy?.data === data && s.confirmBuy.until > now)) {
            s.confirmBuy = { data, until: now + 30_000 };
            await answer(`⚠️ This buy moves the price ${impact.toFixed(0)}%. Tap again within 30 s to confirm.`, true);
            return;
          }
          s.confirmBuy = undefined;
        }
        const amount = side === 'buy' ? QUICK_BUYS[Number(c)] : (/^\d{1,5}$/.test(c ?? '') && Number(c) >= 1 && Number(c) <= 10_000 ? BigInt(c) : undefined);
        if (amount === undefined) break;
        await answer(side === 'buy' ? `🟢 Buying ${bchShort(amount)} ${U()}…` : `🔴 Selling ${Number(amount) / 100}%…`);
        await tradeAndRefresh(d, userId, chatId, side, amount, mid);
        return;
      }
      await show(tokenScreen(d, userId));
      break;
    }
    case 'c': {
      if (b === 'x') { await answer(); if (s.chart?.messageId === mid) s.chart = undefined; await d.io.remove?.(chatId, mid); return; }
      if (!isRange(b) || !d.io.sendPhoto || !d.io.editPhoto) { await answer(); return; }
      // From the chart message: redraw it. From the token panel: a new chart for its token.
      // An old chart we no longer know (bot restarted): never redraw it with another token.
      const inPlace = s.chart?.messageId === mid;
      const category = inPlace ? s.chart!.category : s.panel?.messageId === mid ? s.token?.category : undefined;
      if (!category) { await answer('Open the token again to see its chart.'); return; }
      const v = await chartView(d, userId, category, b);
      if (!v) { await answer('No price history for this token yet.'); return; }
      await answer();
      if (inPlace) await d.io.editPhoto(chatId, mid, v.png, v.caption, { keyboard: v.keyboard });
      else {
        const sent = await d.io.sendPhoto(chatId, v.png, v.caption, { keyboard: v.keyboard });
        s.chart = { category, messageId: sent.message_id };
      }
      return;
    }
    case 'del':
      stopAutoRefresh(userId);
      await answer();
      await d.io.remove?.(chatId, mid);
      return;
    case 'l': {
      if (!s.token) { await show(homeScreen(d, userId)); break; }
      s.limit ??= { kind: 'dip', triggerPct: -10, amountSats: QUICK_BUYS[1], sellBps: 5000n };
      if (b === 'k' && (c === 'dip' || c === 'tp' || c === 'alert')) { s.limit.kind = c; s.limit.triggerPct = TRIGGERS[c][0]; }
      if (b === 'g') s.limit.triggerPct = TRIGGERS[s.limit.kind][Number(c)] ?? s.limit.triggerPct;
      if (b === 'a') s.limit.amountSats = BUY_PRESETS[Number(c)] ?? s.limit.amountSats;
      if (b === 's' && ['2500', '5000', '10000'].includes(c ?? '')) s.limit.sellBps = BigInt(c);
      if (b === 'gx') { await answer(); await prompt(d, userId, chatId, 'limitTrigger', `Trigger as a % move from now (e.g. ${s.limit.kind === 'tp' || s.limit.kind === 'alert' ? '+40' : '-15'})`, s.limit.kind === 'tp' || s.limit.kind === 'alert' ? '+40' : '-15'); return; }
      if (b === 'ax') { await answer(); await prompt(d, userId, chatId, 'limitBuyAmount', `How much ${U()} to buy with? (e.g. 0.003)`, '0.003'); return; }
      if (b === 'c') {
        toast = await createOrder(d, userId, chatId);
        alert = !toast.startsWith('✅');
        if (!alert) { await show(ordersScreen(d, userId)); break; }
      }
      await show(limitScreen(d, userId));
      break;
    }
    default:
      await show(homeScreen(d, userId));
  }
  await answer(toast, alert);
}

/** DM text that the UI may own: answers to a prompt, or a pasted token. Returns true if handled. */
export async function handleUiText(d: UiDeps, msg: TgMessage): Promise<boolean> {
  if (msg.chat.type !== 'private' || !msg.from || !msg.text) return false;
  const userId = msg.from.id;
  const chatId = msg.chat.id;
  const s = session(userId);
  const text = msg.text.trim();
  const now = d.now?.() ?? Date.now();

  if (s.pending && s.pending.expires > now) {
    const { kind, promptId } = s.pending;
    s.pending = undefined;
    // Answered: remove the question so its grey input hint ("-15", "0.002"...) goes away.
    if (promptId) await d.io.remove?.(chatId, promptId).catch(() => undefined);
    if (kind === 'withdrawAddress') { await createWallet(d, userId, chatId, text); return true; }
    if (kind === 'withdrawSats' || kind === 'withdrawTokens') { await withdrawSomeFromText(d, userId, chatId, kind, text); return true; }
    if (kind === 'buyAmount' || kind === 'limitBuyAmount') {
      const sats = parseBchAmount(text);
      if (!sats) { await d.io.send(chatId, '⚠️ Send an amount like 0.002'); s.pending = { kind, expires: now + PENDING_MS }; return true; }
      if (kind === 'buyAmount' && s.token) { await tradeAndRefresh(d, userId, chatId, 'buy', sats, s.panel?.messageId); }
      if (kind === 'limitBuyAmount' && s.limit) { s.limit.amountSats = sats; await render(d, userId, chatId, await limitScreen(d, userId)); }
      return true;
    }
    if (kind === 'sellPct') {
      const bps = parsePercent(text);
      if (!bps || !s.token) { await d.io.send(chatId, '⚠️ Send a percent like 33'); return true; }
      await tradeAndRefresh(d, userId, chatId, 'sell', bps, s.panel?.messageId);
      return true;
    }
    if (kind === 'limitTrigger') {
      const m = text.replace('%', '').match(/^([+-]?)(\d{1,3}(?:\.\d{1,2})?)$/);
      if (!m || !s.limit) { await d.io.send(chatId, '⚠️ Send a % like -15 or +40'); return true; }
      let pct = Number(m[2]);
      if (s.limit.kind !== 'tp') pct = -Math.abs(pct); else pct = Math.abs(pct);
      if (pct <= -100 || pct === 0) { await d.io.send(chatId, '⚠️ That trigger is out of range.'); return true; }
      s.limit.triggerPct = pct;
      await render(d, userId, chatId, await limitScreen(d, userId));
      return true;
    }
  }
  s.pending = undefined;

  // A pasted token id (or exact name) opens its trade panel.
  const cat = resolveAnyToken(d, text);
  if (cat) { await openTokenPanel(d, userId, chatId, cat); return true; }
  return false;
}

/** Slash commands the UI owns in DMs. Returns true if handled. */
export async function handleUiCommand(d: UiDeps, msg: TgMessage, command: string, args: string): Promise<boolean> {
  if (msg.chat.type !== 'private' || !msg.from) return false;
  const userId = msg.from.id;
  const chatId = msg.chat.id;
  stopAutoRefresh(userId);
  switch (command) {
    case 'start':
    case 'menu':
    case 'home':
      await render(d, userId, chatId, await homeScreen(d, userId));
      return true;
    case 'wallets':
      await render(d, userId, chatId, await walletsScreen(d, userId));
      return true;
    case 'positions':
      await render(d, userId, chatId, await positionsScreen(d, userId));
      return true;
    case 'orders':
      await render(d, userId, chatId, await ordersScreen(d, userId));
      return true;
    case 'deposit':
      await render(d, userId, chatId, await depositScreen(d, userId));
      return true;
    case 'withdraw':
      if (args.trim()) return false; // "/withdraw confirm" keeps its text flow
      await render(d, userId, chatId, await withdrawScreen(d, userId));
      return true;
    case 'settings':
      await render(d, userId, chatId, settingsScreen(d, userId));
      return true;
    case 'buy':
    case 'sell': {
      if (args.trim().split(/\s+/).length > 1) return false; // "/buy TEST 0.001" keeps its text flow
      const cat = args.trim() ? resolveAnyToken(d, args) : null;
      if (cat) { await openTokenPanel(d, userId, chatId, cat); return true; }
      await render(d, userId, chatId, command === 'buy' ? await buyPickScreen(d, userId) : await positionsScreen(d, userId, true));
      return true;
    }
  }
  return false;
}
