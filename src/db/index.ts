// Telegram bot database (SQLite): updates dedupe, the chat log Minty sees,
// per-group switches, Smart Wallets, user settings and orders. This repo's own
// database; nothing here is shared with the Minty X agent.
import Database from 'better-sqlite3';
import path from 'path';
import { mkdirSync } from 'fs';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// BOT_DB_PATH picks the database file (tests point it at a throwaway file).
const envPath = process.env.BOT_DB_PATH ?? process.env.MINTY_DB_PATH;
const DB_PATH = envPath ? path.resolve(envPath) : path.join(__dirname, '../../db/minty-telegram.db');
mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');

// ---------------------------------------------------------------------------
// Telegram (2026-11-13, Phase 1 of the Telegram + MintyVault plan, see
// docs/telegram.md). Users and chats are keyed by Telegram's numeric ids,
// never by username (usernames can change hands).
// telegram_updates: update_id dedupe, since Telegram retries a webhook
//   delivery that didn't get a 200 in time.
// telegram_messages: what Minty saw (questions addressed to her) and what she
//   said. Doubles as the rolling context window and the rate-limit ledger:
//   every 'user' row is one LLM call attempted.
// telegram_chats: per-group on/off switch set by group admins.
db.exec(`
  CREATE TABLE IF NOT EXISTS telegram_updates (
    update_id INTEGER PRIMARY KEY,
    received_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS telegram_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id INTEGER NOT NULL,
    message_id INTEGER,
    from_id INTEGER,
    from_name TEXT,
    role TEXT NOT NULL CHECK (role IN ('user', 'minty')),
    text TEXT NOT NULL,
    dry_run INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_telegram_messages_chat ON telegram_messages (chat_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_telegram_messages_from ON telegram_messages (from_id, created_at);

  CREATE TABLE IF NOT EXISTS telegram_chats (
    chat_id INTEGER PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 1,
    title TEXT,
    updated_at TEXT NOT NULL
  );
`);

// True the first time an update_id is seen, false on a retry/duplicate.
export function markTelegramUpdateSeen(updateId: number): boolean {
  const r = db.prepare('INSERT OR IGNORE INTO telegram_updates (update_id, received_at) VALUES (?, ?)')
    .run(updateId, new Date().toISOString());
  return r.changes === 1;
}

export function logTelegramMessage(m: {
  chatId: number; messageId: number | null; fromId: number | null; fromName: string | null;
  role: 'user' | 'minty'; text: string; dryRun: boolean;
}): void {
  db.prepare(`
    INSERT INTO telegram_messages (chat_id, message_id, from_id, from_name, role, text, dry_run, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(m.chatId, m.messageId, m.fromId, m.fromName, m.role, m.text, m.dryRun ? 1 : 0, new Date().toISOString());
}

// Last n messages in a chat, oldest first.
export function getRecentTelegramMessages(chatId: number, n: number): Array<{ role: 'user' | 'minty'; from_name: string | null; text: string }> {
  const rows = db.prepare(`
    SELECT role, from_name, text FROM telegram_messages
    WHERE chat_id = ? ORDER BY id DESC LIMIT ?
  `).all(chatId, n) as Array<{ role: 'user' | 'minty'; from_name: string | null; text: string }>;
  return rows.reverse();
}

export function getTelegramUsage(chatId: number, fromId: number): { userHour: number; chatHour: number; chatDay: number; globalDay: number } {
  const hourAgo = new Date(Date.now() - 3_600_000).toISOString();
  const dayAgo = new Date(Date.now() - 86_400_000).toISOString();
  const count = (sql: string, ...args: unknown[]) => (db.prepare(sql).get(...args) as { c: number }).c;
  return {
    userHour: count(`SELECT COUNT(*) c FROM telegram_messages WHERE role = 'user' AND from_id = ? AND created_at > ?`, fromId, hourAgo),
    chatHour: count(`SELECT COUNT(*) c FROM telegram_messages WHERE role = 'user' AND chat_id = ? AND created_at > ?`, chatId, hourAgo),
    chatDay: count(`SELECT COUNT(*) c FROM telegram_messages WHERE role = 'user' AND chat_id = ? AND created_at > ?`, chatId, dayAgo),
    globalDay: count(`SELECT COUNT(*) c FROM telegram_messages WHERE role = 'user' AND created_at > ?`, dayAgo),
  };
}

export function isTelegramChatEnabled(chatId: number): boolean {
  const row = db.prepare('SELECT enabled FROM telegram_chats WHERE chat_id = ?').get(chatId) as { enabled: number } | undefined;
  return row ? row.enabled === 1 : true;
}

export function setTelegramChatEnabled(chatId: number, enabled: boolean, title: string | null): void {
  db.prepare(`
    INSERT INTO telegram_chats (chat_id, enabled, title, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(chat_id) DO UPDATE SET enabled = excluded.enabled, title = excluded.title, updated_at = excluded.updated_at
  `).run(chatId, enabled ? 1 : 0, title, new Date().toISOString());
}

// telegram_vaults (2026-11-14): one MintyVault per Telegram user, chipnet test
// phase. params_json is everything needed to rebuild the vault (and rescue it):
// the P2SH32 address is a hash of these exact values, so this row must never
// be edited or lost. The user also gets a copy (vault.json) at creation.
db.exec(`
  CREATE TABLE IF NOT EXISTS telegram_vaults (
    user_id INTEGER PRIMARY KEY,
    network TEXT NOT NULL,
    withdraw_address TEXT NOT NULL,
    vault_address TEXT NOT NULL,
    params_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
`);

export interface TelegramVaultRow {
  user_id: number; network: string; withdraw_address: string; vault_address: string; params_json: string; created_at: string;
}

// ---- Smart Wallets (2026-11-17): many per user, one active ----
// telegram_wallets supersedes telegram_vaults (rows are migrated once, below).
// params_json is everything needed to rebuild a wallet's contracts (and rescue
// it): never edit it. "Archived" wallets are hidden, never deleted.
db.exec(`
  CREATE TABLE IF NOT EXISTS telegram_wallets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    label TEXT NOT NULL,
    network TEXT NOT NULL,
    withdraw_address TEXT NOT NULL,
    vault_address TEXT NOT NULL,
    params_json TEXT NOT NULL,
    preset TEXT NOT NULL DEFAULT 'legacy',
    archived INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_telegram_wallets_user ON telegram_wallets (user_id, archived);
  CREATE TABLE IF NOT EXISTS telegram_user_settings (
    user_id INTEGER PRIMARY KEY,
    active_wallet_id INTEGER,
    slippage_bps INTEGER NOT NULL DEFAULT 200,
    withdraw_address TEXT
  );
  INSERT INTO telegram_wallets (user_id, label, network, withdraw_address, vault_address, params_json, preset, created_at)
    SELECT v.user_id, 'W1', v.network, v.withdraw_address, v.vault_address, v.params_json, 'legacy', v.created_at
    FROM telegram_vaults v
    WHERE NOT EXISTS (SELECT 1 FROM telegram_wallets w WHERE w.vault_address = v.vault_address);
`);

export interface TelegramWalletRow {
  id: number; user_id: number; label: string; network: string; withdraw_address: string; vault_address: string;
  params_json: string; preset: string; archived: number; created_at: string;
}
/** slippage_bps = buy slippage; sell_slippage_bps = sell slippage. */
export interface TelegramUserSettings { user_id: number; active_wallet_id: number | null; slippage_bps: number; sell_slippage_bps: number; withdraw_address: string | null; /** Display currency (src/telegram/fiat.ts), default BCH. Display only. */ currency: string }

if (!(db.prepare("PRAGMA table_info(telegram_user_settings)").all() as Array<{ name: string }>).some(c => c.name === 'sell_slippage_bps')) {
  db.exec('ALTER TABLE telegram_user_settings ADD COLUMN sell_slippage_bps INTEGER NOT NULL DEFAULT 200');
}
if (!(db.prepare("PRAGMA table_info(telegram_user_settings)").all() as Array<{ name: string }>).some(c => c.name === 'currency')) {
  db.exec("ALTER TABLE telegram_user_settings ADD COLUMN currency TEXT NOT NULL DEFAULT 'BCH'");
}

export function listWallets(userId: number): TelegramWalletRow[] {
  return db.prepare('SELECT * FROM telegram_wallets WHERE user_id = ? AND archived = 0 ORDER BY id').all(userId) as TelegramWalletRow[];
}

export function getWallet(userId: number, id: number): TelegramWalletRow | null {
  return (db.prepare('SELECT * FROM telegram_wallets WHERE id = ? AND user_id = ? AND archived = 0').get(id, userId) as TelegramWalletRow | undefined) ?? null;
}

export function getUserSettings(userId: number): TelegramUserSettings {
  return (db.prepare('SELECT * FROM telegram_user_settings WHERE user_id = ?').get(userId) as TelegramUserSettings | undefined)
    ?? { user_id: userId, active_wallet_id: null, slippage_bps: 200, sell_slippage_bps: 200, withdraw_address: null, currency: 'BCH' };
}

export function updateUserSettings(userId: number, patch: Partial<Omit<TelegramUserSettings, 'user_id'>>): void {
  const cur = getUserSettings(userId);
  const next = { ...cur, ...patch };
  db.prepare(`
    INSERT INTO telegram_user_settings (user_id, active_wallet_id, slippage_bps, sell_slippage_bps, withdraw_address, currency) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET active_wallet_id = excluded.active_wallet_id, slippage_bps = excluded.slippage_bps,
      sell_slippage_bps = excluded.sell_slippage_bps, withdraw_address = excluded.withdraw_address, currency = excluded.currency
  `).run(userId, next.active_wallet_id, next.slippage_bps, next.sell_slippage_bps, next.withdraw_address, next.currency);
}

/** The wallet trades go to: the chosen active one, else the first. */
export function activeWallet(userId: number): TelegramWalletRow | null {
  const s = getUserSettings(userId);
  return (s.active_wallet_id !== null ? getWallet(userId, s.active_wallet_id) : null) ?? listWallets(userId)[0] ?? null;
}

/** Adds a wallet (label W1, W2, ...) and makes it active. Returns it. */
export function addWallet(r: { user_id: number; network: string; withdraw_address: string; vault_address: string; params_json: string; preset: string }): TelegramWalletRow {
  const n = (db.prepare('SELECT COUNT(*) c FROM telegram_wallets WHERE user_id = ?').get(r.user_id) as { c: number }).c;
  const res = db.prepare(`
    INSERT INTO telegram_wallets (user_id, label, network, withdraw_address, vault_address, params_json, preset, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(r.user_id, `W${n + 1}`, r.network, r.withdraw_address, r.vault_address, r.params_json, r.preset, new Date().toISOString());
  const id = Number(res.lastInsertRowid);
  updateUserSettings(r.user_id, { active_wallet_id: id, withdraw_address: r.withdraw_address });
  return getWallet(r.user_id, id)!;
}

/**
 * Orders still holding a wallet's funds on-chain: open ones, and closed ones
 * whose coins the watcher has not returned yet. Orders without a wallet id
 * (text commands before 2026-12-08) count for every wallet: we can't tell whose they are.
 */
export function walletOrderFunds(userId: number, walletId: number): { open: number; returning: number } {
  const r = db.prepare(`SELECT SUM(status = 'open') AS open, SUM(status != 'open') AS back FROM telegram_orders
    WHERE user_id = ? AND (wallet_id = ? OR wallet_id IS NULL) AND status IN ('open', 'cancelled', 'expired', 'failed')
    AND onchain IS NOT NULL AND onchain != '[]'`).get(userId, walletId) as { open: number | null; back: number | null };
  return { open: r.open ?? 0, returning: r.back ?? 0 };
}

/**
 * Archives a wallet, unless orders still hold its funds: the watcher skips
 * archived wallets, so their order coins would never fill or come back.
 * Returns false (and changes nothing) in that case.
 */
export function archiveWallet(userId: number, id: number): boolean {
  const f = walletOrderFunds(userId, id);
  if (f.open + f.returning > 0) return false;
  forceArchive(userId, id);
  return true;
}

function forceArchive(userId: number, id: number): void {
  db.prepare('UPDATE telegram_wallets SET archived = 1 WHERE id = ? AND user_id = ?').run(id, userId);
  if (getUserSettings(userId).active_wallet_id === id) updateUserSettings(userId, { active_wallet_id: null });
}

/** Every wallet not archived, all users (startup checks). */
export function allLiveWallets(): TelegramWalletRow[] {
  return db.prepare('SELECT * FROM telegram_wallets WHERE archived = 0 ORDER BY id').all() as TelegramWalletRow[];
}

/**
 * A wallet made with an older contract version: this code can't read
 * it (its addresses come from the old bytecode). Archive it and close its open
 * orders. Funds stay safe on-chain and come out with the keyless rescue; order
 * coins keep their record (onchain) for a keyless refund, and the watcher skips
 * them because the wallet is gone.
 */
export function retireWallet(userId: number, id: number): number {
  forceArchive(userId, id);
  return db.prepare("UPDATE telegram_orders SET status = 'cancelled', note = 'wallet retired (older contract version)', updated_at = ? WHERE user_id = ? AND wallet_id = ? AND status = 'open'")
    .run(new Date().toISOString(), userId, id).changes;
}

// Text-command compatibility (/vault, /deposit, ...): they act on the active wallet.
export interface TelegramVaultRow {
  user_id: number; network: string; withdraw_address: string; vault_address: string; params_json: string; created_at: string;
}

export function getTelegramVault(userId: number): TelegramVaultRow | null {
  const w = activeWallet(userId);
  return w && { user_id: w.user_id, network: w.network, withdraw_address: w.withdraw_address, vault_address: w.vault_address, params_json: w.params_json, created_at: w.created_at };
}

/** /vault <address>: creates the first wallet only (more wallets: the Wallets menu). */
export function createTelegramVault(r: Omit<TelegramVaultRow, 'created_at'>): boolean {
  if (listWallets(r.user_id).length > 0) return false;
  addWallet({ ...r, preset: 'default' });
  return true;
}

/** /vault reset (empty wallet only, checked by the caller): archives the active wallet. */
export function deleteTelegramVault(userId: number): boolean {
  const w = activeWallet(userId);
  return w ? archiveWallet(userId, w.id) : true;
}

// telegram_orders: limit buys, take-profits (on-chain MintyOrder coins) and price alerts.
// The watcher (src/telegram/order-watcher.ts) checks open orders against the
// live Cauldron price and asks the signer to execute triggered ones.
//   side buy:  amount = sats to spend.            Triggers when price <= trigger_price.
//   side sell: amount = basis points of holding.  direction 'above' (take profit) or 'below' (stop loss).
db.exec(`
  CREATE TABLE IF NOT EXISTS telegram_orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    chat_id INTEGER NOT NULL,
    side TEXT NOT NULL CHECK (side IN ('buy', 'sell')),
    category TEXT NOT NULL,
    amount TEXT NOT NULL,
    trigger_price REAL NOT NULL,
    direction TEXT NOT NULL CHECK (direction IN ('above', 'below')),
    ref_price REAL NOT NULL,
    slippage_bps INTEGER NOT NULL,
    kind TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'filled', 'failed', 'cancelled', 'expired')),
    note TEXT,
    txid TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_telegram_orders_open ON telegram_orders (status, category);
  CREATE INDEX IF NOT EXISTS idx_telegram_orders_user ON telegram_orders (user_id, status);
`);
// Orders belong to a wallet (multi-wallet, 2026-11-17). Older rows: NULL = the user's active wallet.
if (!(db.prepare("PRAGMA table_info(telegram_orders)").all() as Array<{ name: string }>).some(c => c.name === 'wallet_id')) {
  db.exec('ALTER TABLE telegram_orders ADD COLUMN wallet_id INTEGER');
}
// Per-user order numbers (2026-11-19): a user's 1st order is #1, 2nd #2, ... Never reused or
// renumbered, independent of other users. `id` stays the internal key. Older rows are numbered
// per user in creation order.
if (!(db.prepare("PRAGMA table_info(telegram_orders)").all() as Array<{ name: string }>).some(c => c.name === 'num')) {
  db.exec(`
    ALTER TABLE telegram_orders ADD COLUMN num INTEGER;
    UPDATE telegram_orders SET num = (SELECT COUNT(*) FROM telegram_orders t2 WHERE t2.user_id = telegram_orders.user_id AND t2.id <= telegram_orders.id);
  `);
}
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_telegram_orders_user_num ON telegram_orders (user_id, num)');
// 2026-11-21: on-chain limit orders. JSON list of the order's coins (signer OrderCoin[]) still
// on-chain; emptied as they fill or return to the wallet. NULL = off-chain (price alerts).
if (!(db.prepare("PRAGMA table_info(telegram_orders)").all() as Array<{ name: string }>).some(c => c.name === 'onchain')) {
  db.exec('ALTER TABLE telegram_orders ADD COLUMN onchain TEXT');
}

export interface TelegramOrderRow {
  id: number; user_id: number; chat_id: number; side: 'buy' | 'sell'; category: string; amount: string;
  trigger_price: number; direction: 'above' | 'below'; ref_price: number; slippage_bps: number; kind: string;
  status: 'open' | 'filled' | 'failed' | 'cancelled' | 'expired'; note: string | null; txid: string | null;
  created_at: string; updated_at: string; expires_at: string;
  wallet_id?: number | null;
  /** The user's own order number (#1, #2, ...), shown everywhere instead of `id`. */
  num: number;
  /** On-chain order coins still open (JSON OrderCoin[]); null for alerts. */
  onchain?: string | null;
}

/** Stores a new order and returns its per-user number (what the user sees as #n). */
export function createTelegramOrder(o: Omit<TelegramOrderRow, 'id' | 'num' | 'status' | 'note' | 'txid' | 'created_at' | 'updated_at'>): number {
  const now = new Date().toISOString();
  return db.transaction(() => {
    const num = (db.prepare('SELECT COALESCE(MAX(num), 0) + 1 AS n FROM telegram_orders WHERE user_id = ?').get(o.user_id) as { n: number }).n;
    db.prepare(`
      INSERT INTO telegram_orders (user_id, chat_id, side, category, amount, trigger_price, direction, ref_price, slippage_bps, kind, created_at, updated_at, expires_at, wallet_id, num, onchain)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(o.user_id, o.chat_id, o.side, o.category, o.amount, o.trigger_price, o.direction, o.ref_price, o.slippage_bps, o.kind, now, now, o.expires_at, o.wallet_id ?? null, num, o.onchain ?? null);
    // A slow placement can finish after its wallet was archived (the queue watchdog lets the next
    // job run): bring the wallet back, or the watcher would skip its order coins for good.
    if (o.wallet_id && o.onchain && o.onchain !== '[]') db.prepare('UPDATE telegram_wallets SET archived = 0 WHERE id = ? AND user_id = ?').run(o.wallet_id, o.user_id);
    return num;
  })();
}
export function listTelegramOrders(userId: number, status: TelegramOrderRow['status'] | 'all' = 'open'): TelegramOrderRow[] {
  return (status === 'all'
    ? db.prepare('SELECT * FROM telegram_orders WHERE user_id = ? ORDER BY id DESC LIMIT 30').all(userId)
    : db.prepare('SELECT * FROM telegram_orders WHERE user_id = ? AND status = ? ORDER BY id').all(userId, status)) as TelegramOrderRow[];
}

export function openTelegramOrders(): TelegramOrderRow[] {
  return db.prepare("SELECT * FROM telegram_orders WHERE status = 'open' ORDER BY id").all() as TelegramOrderRow[];
}

export function updateTelegramOrder(id: number, patch: { status?: TelegramOrderRow['status']; note?: string | null; txid?: string | null; onchain?: string | null }): void {
  db.prepare(`
    UPDATE telegram_orders SET status = COALESCE(?, status), note = ?, txid = COALESCE(?, txid), onchain = CASE WHEN ? THEN ? ELSE onchain END, updated_at = ? WHERE id = ?
  `).run(patch.status ?? null, patch.note ?? null, patch.txid ?? null, patch.onchain !== undefined ? 1 : 0, patch.onchain ?? null, new Date().toISOString(), id);
}

/** Closed orders (cancelled / expired / failed) whose on-chain coins still have to go back to the wallet. */
export function closingTelegramOrders(): TelegramOrderRow[] {
  return db.prepare("SELECT * FROM telegram_orders WHERE status IN ('cancelled', 'expired', 'failed') AND onchain IS NOT NULL AND onchain != '[]' ORDER BY id").all() as TelegramOrderRow[];
}

/** Cancels one open order by its per-user number (null = all open orders). Returns how many. */
export function cancelTelegramOrders(userId: number, num: number | null): number {
  const now = new Date().toISOString();
  const r = num === null
    ? db.prepare("UPDATE telegram_orders SET status = 'cancelled', updated_at = ? WHERE user_id = ? AND status = 'open'").run(now, userId)
    : db.prepare("UPDATE telegram_orders SET status = 'cancelled', updated_at = ? WHERE user_id = ? AND num = ? AND status = 'open'").run(now, userId, num);
  return r.changes;
}
