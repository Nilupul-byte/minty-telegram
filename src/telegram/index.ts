// Telegram adapter wiring: config, bot identity, and the webhook endpoint
// mounted by src/bot.ts. Disabled (route returns 404) unless
// TELEGRAM_BOT_TOKEN and a valid TELEGRAM_WEBHOOK_SECRET are both set.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { getMe, sendMessage, sendTyping, getChatMemberStatus, sendDocument } from './api.js';
import { readVaultConfig, VaultService, parseWithdrawAddress } from '../vault/service.js';
import { parseWallet, type WalletJson } from '../vault/wallet-record.js';
import { buildRescueFile } from '../vault/vendor/rescue.js';
import { binToHex } from '@bitauth/libauth';
import { Market, quote } from '../vault/market.js';
import { signerFromEnv } from '../vault/signer-client.js';
import { cashAddressToLockingBytecode } from '@bitauth/libauth';
import type { TradeDeps, TokenBook, UserVault } from './trade-commands.js';
import { startOrderWatcher } from './order-watcher.js';
import { handleUpdate, type HandlerDeps } from './handler.js';
import { secretMatches, isValidSecretToken, readLimitsFromEnv } from './routing.js';
import type { BotIdentity, TgUpdate } from './types.js';
import { resolveDryRun } from '../dry-run.js';
import { mintyAnswerFromEnv } from '../minty/answer-client.js';
import { isCurrency, makeMoney, RateFeed } from './fiat.js';
import {
  markTelegramUpdateSeen, logTelegramMessage, getRecentTelegramMessages, getTelegramUsage,
  isTelegramChatEnabled, setTelegramChatEnabled, getTelegramVault, createTelegramVault, deleteTelegramVault,
  createTelegramOrder, listTelegramOrders, cancelTelegramOrders, openTelegramOrders, closingTelegramOrders, updateTelegramOrder,
  listWallets, getWallet, activeWallet, addWallet, archiveWallet, getUserSettings, updateUserSettings, allLiveWallets, retireWallet, walletOrderFunds,
} from '../db/index.js';
import { sendPanel, editPanel, answerCallback, deletePanel, sendPhoto, editPhoto } from './api.js';
import { guardrailsToJson } from '../vault/presets.js';
import type { UiDeps } from './ui.js';
import { StatsService, holdingsVia } from '../stats/service.js';
import { publicStats } from '../stats/compute.js';
import { renderStatsPage } from '../stats/page.js';
import { BASE_SECURITY_HEADERS, pageSecurityHeaders } from '../stats/headers.js';
import { hasLogo, iconCategories } from '../stats/assets.js';

export const TELEGRAM_WEBHOOK_PATH = '/telegram/webhook';
const MAX_BODY_BYTES = 1_000_000;

let bot: BotIdentity | null = null;
let botLookup: Promise<BotIdentity | null> | null = null;

export function telegramEnabled(): boolean {
  return process.env.TELEGRAM_ENABLED === 'true'
    && !!process.env.TELEGRAM_BOT_TOKEN
    && isValidSecretToken(process.env.TELEGRAM_WEBHOOK_SECRET);
}

async function getBot(): Promise<BotIdentity | null> {
  if (bot) return bot;
  botLookup ??= getMe()
    .then(b => (bot = b))
    .catch(err => {
      console.error(`[telegram] getMe failed: ${err instanceof Error ? err.message : err}`);
      return null;
    })
    .finally(() => { botLookup = null; });
  return botLookup;
}

/** Rule 5: wallets from an older contract version are retired at startup (see retireWallet). */
export function retireOutdatedWallets(): number {
  let n = 0;
  for (const w of allLiveWallets()) {
    try { parseWallet(JSON.parse(w.params_json) as WalletJson); continue; } catch { /* older contract version */ }
    const orders = retireWallet(w.user_id, w.id);
    n++;
    console.log(`[telegram] retired wallet ${w.id} (${w.label}, user ${w.user_id}): older contract version, ${orders} open order(s) closed; funds stay withdrawable with the keyless rescue`);
  }
  return n;
}

export async function initTelegram(): Promise<void> {
  if (process.env.TELEGRAM_ENABLED !== 'true') {
    console.log('[telegram] Disabled (TELEGRAM_ENABLED != true)');
    return;
  }
  if (!telegramEnabled()) {
    console.warn('[telegram] TELEGRAM_ENABLED=true but TELEGRAM_BOT_TOKEN or a valid TELEGRAM_WEBHOOK_SECRET is missing; webhook stays off');
    return;
  }
  const b = await getBot();
  const dry = resolveDryRun(process.env.DRY_RUN_TELEGRAM);
  if (vaultConfig) retireOutdatedWallets();
  console.log(`[telegram] Smart Wallets: ${vaultConfig ? `ON (${vaultConfig.network})` : 'off'}`);
  console.log(`[telegram] Trading: ${tradeDeps?.signer ? `ON via signer ${process.env.SIGNER_URL}, ${tokenBook.list.length} token(s)` : 'off (no SIGNER_URL/SIGNER_SHARED_SECRET)'}`);
  if (tradeDeps?.signer) {
    startOrderWatcher({
      ...tradeDeps,
      open: openTelegramOrders,
      closing: closingTelegramOrders,
      update: updateTelegramOrder,
      vaultFor: userVault,
      // Same display currency as the screens (Settings 💱): fiat when chosen, sats alongside.
      money: async uid => {
        const raw = getUserSettings(uid).currency;
        const code = isCurrency(raw) ? raw : 'BCH';
        const rate = code === 'BCH' ? null : await rateFeed.rate(code).catch(() => null);
        return makeMoney(code, rate, { testnet: vaultConfig?.network !== 'mainnet' });
      },
      notify: async (chatId, text) => {
        if (dry) console.log(`[telegram] DRY RUN order notice to ${chatId}: ${text}`);
        else await sendMessage(chatId, text);
      },
      notifyHtml: async (chatId, html) => {
        if (dry) console.log(`[telegram] DRY RUN order notice to ${chatId}: ${html}`);
        else await sendPanel(chatId, html);
      },
    }, Number(process.env.ORDER_WATCH_INTERVAL_MS ?? 20_000));
    console.log('[telegram] Limit-order watcher started');
  }
  console.log(`[telegram] Webhook on ${TELEGRAM_WEBHOOK_PATH}${b ? ` as @${b.username}` : ' (bot identity not loaded yet)'}${dry ? ' — DRY RUN' : ''}`);
}

// Vault commands are on only when VAULT_* env is complete and the network is
// chipnet, or mainnet with the explicit acknowledgement (see
// src/vault/service.ts). Built once: the Electrum provider is reused.
const vaultConfig = readVaultConfig();
const vaultService = vaultConfig ? new VaultService(vaultConfig) : null;

// Trading: market reads (no key) + the signer client. Token names come from
// VAULT_TOKEN_NAMES ("NAME:category,..."), categories from VAULT_ALLOWLIST.
const tokenBook: TokenBook = (() => {
  const names = new Map<string, string>();
  for (const pair of (process.env.VAULT_TOKEN_NAMES ?? '').split(',').map(x => x.trim()).filter(Boolean)) {
    const [name, cat] = pair.split(':').map(x => x.trim());
    if (name && cat) names.set(cat.toLowerCase(), name);
  }
  return { list: (vaultConfig?.allowlist ?? []).map(c => ({ category: c, name: names.get(c) ?? null })) };
})();

const market = vaultConfig ? new Market({ network: vaultConfig.network, electrumHost: vaultConfig.electrumHost, extraPools: process.env.VAULT_EXTRA_POOLS, poolCacheMs: 15_000 }) : null;
// Keep the reviewed tokens warm: pool lists (cached 5 min), pool reads (so the
// Buy list never waits on ~340 chain reads: 15-40 s on mainnet) and metadata
// (decimals, icon). One token at a time, every 2 min. Trades and orders still
// read the chain fresh.
if (market) {
  const warm = async () => {
    for (const t of tokenBook.list) {
      await market.pools(t.category).catch(() => undefined);
      await market.meta(t.category).catch(() => undefined);
    }
  };
  setTimeout(() => { void warm(); }, 5_000).unref();
  setInterval(() => { void warm(); }, 2 * 60_000).unref();
}
const signer = signerFromEnv();
// Q&A is answered by Minty's backend (persona lives in the Minty repo).
const askMinty = mintyAnswerFromEnv();
// Display currency rates (BitPay, CoinGecko fallback; cached). Display only, never used to trade.
const rateFeed = new RateFeed();

// Stats (public /stats page + per-wallet PnL in the bot), from the signer's ledger.
const stats = market && signer?.ledger ? new StatsService({
  ledger: () => signer.ledger!(),
  price: c => market.price(c),
  liquidationValue: async (c, tokens) => {
    const pools = await market.pools(c);
    try { const q = quote(pools, 'sell', tokens); return q.out > 0n ? q.out : 0n; } catch { return 0n; } // no pool can take it: worth 0 now
  },
  holdings: holdingsVia(lock => market.coinsAt(lock)),
}) : null;
const tokenName = (c: string) => tokenBook.list.find(t => t.category === c)?.name ?? `${c.slice(0, 8)}…`;

/** GET /stats (HTML) and /stats.json for the web server. Returns false if not a stats route. */
export async function handleStatsRequest(pathname: string, res: ServerResponse): Promise<boolean> {
  if (pathname !== '/stats' && pathname !== '/stats.json') return false;
  const [s, dash] = stats ? await Promise.all([stats.get().catch(() => null), stats.dashboard().catch(() => null)]) : [null, null];
  const pub = s ? publicStats(s, tokenName, dash ?? undefined, { showRevenue: process.env.STATS_SHOW_REVENUE === 'true' }) : null;
  if (pathname === '/stats.json') {
    res.writeHead(pub ? 200 : 503, { ...BASE_SECURITY_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify(pub ?? { error: 'stats unavailable' }));
  } else {
    const height = market ? await market.provider.getBlockHeight().catch(() => null) : null;
    const b = await getBot().catch(() => null);
    const html = renderStatsPage(pub, { network: vaultConfig?.network ?? 'chipnet', botUsername: b?.username, blockHeight: height, icons: iconCategories, logo: hasLogo });
    res.writeHead(200, { ...pageSecurityHeaders(html), 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=30' });
    res.end(html);
  }
  return true;
}

function userVault(userId: number, walletId?: number | null): UserVault | null {
  if (!vaultService) return null;
  if (walletId) {
    // A named wallet that is gone (archived, retired) is not the active one: never fall back.
    const w = getWallet(userId, walletId);
    return w ? parseWallet(JSON.parse(w.params_json) as WalletJson) : null;
  }
  const row = getTelegramVault(userId);
  if (!row) return null;
  return parseWallet(JSON.parse(row.params_json) as WalletJson);
}

const tradeDeps: TradeDeps | null = market && vaultService ? {
  tokens: tokenBook,
  price: (c, mode) => market.price(c, mode),
  quote,
  tokenInfo: c => market.tokenInfo(c),
  tokenMeta: c => market.meta(c),
  priceHistory: (c, r) => market.priceHistory(c, r),
  vaultCoins: async v => {
    const lock = cashAddressToLockingBytecode(vaultService!.addresses(v).address);
    if (typeof lock === 'string') throw new Error(lock);
    return market.coinsAt(lock.bytecode);
  },
  signer,
  orders: { create: createTelegramOrder, list: listTelegramOrders, cancel: cancelTelegramOrders },
} : null;

function uiDeps(dry: boolean): UiDeps | undefined {
  if (!vaultService || !tradeDeps) return undefined;
  const s = vaultService;
  const log = (what: string) => async (..._a: unknown[]) => { console.log(`[telegram] DRY RUN ui ${what}`); return { message_id: 0 }; };
  return {
    network: s.network,
    fiat: rateFeed,
    io: dry
      ? { send: log('send'), edit: async () => { console.log('[telegram] DRY RUN ui edit'); }, answer: async () => undefined, sendDocument: async () => { console.log('[telegram] DRY RUN ui document'); } }
      : { send: (c, h, o) => sendPanel(c, h, o), edit: (c, m, h, o) => editPanel(c, m, h, o), answer: answerCallback, sendDocument, remove: deletePanel, sendPhoto, editPhoto },
    wallets: {
      list: listWallets, get: getWallet, active: activeWallet, add: addWallet, archive: archiveWallet, orderFunds: walletOrderFunds,
      settings: getUserSettings, updateSettings: updateUserSettings,
    },
    vault: {
      parse: j => parseWallet(j),
      toJson: v => s.toJson(v),
      address: v => s.addresses(v).address,
      parseAddress: a => parseWithdrawAddress(a, s.network),
      balance: v => s.balance(v),
      budget: v => s.budget(v),
      withdrawAll: v => s.withdrawAll(v),
      pnl: async addr => {
        const st = stats ? await stats.get() : null;
        const w = st?.wallets.get(addr);
        if (!w) return null;
        const cats = new Set([...w.positions.keys(), ...w.byToken.keys()]);
        return {
          trades: w.trades, volumeSats: w.volumeSats, realizedSats: w.realizedSats, unrealizedSats: w.unrealizedSats, openValueSats: w.openValueSats,
          tokens: [...cats].map(c => ({
            category: c, heldTokens: w.positions.get(c)?.tokens ?? 0n, costSats: w.positions.get(c)?.cost ?? 0n,
            valueSats: w.byToken.get(c)?.valueSats ?? null, realizedSats: w.byToken.get(c)?.realizedSats ?? 0n,
          })),
          at: st!.generatedAt,
        };
      },
      withdrawSome: async (v, what) => (signer?.withdraw ? signer.withdraw(v.json, what) : { ok: false as const, code: 'no_signer', message: 'trading signer is off' }),
      create: async (lb, g) => {
        if (!signer?.newVault) throw new Error('no signer to create wallets');
        const r = await signer.newVault(binToHex(lb), guardrailsToJson(g));
        if (!r.ok) throw new Error(`signer could not create the wallet: ${r.code} ${r.message}`);
        return { vault: parseWallet(r.vault), genesisTxid: r.genesisTxid };
      },
      rescueFile: (w, v, genesisTxid) => JSON.stringify(buildRescueFile(v.json, s.provider, {
        network: w.network, label: w.label, withdrawAddress: w.withdraw_address,
        operatorAddress: process.env.VAULT_OPERATOR_ADDRESS, genesisTxid,
      }), null, 2),
    },
    trade: tradeDeps,
    autoRefreshMs: dry ? undefined : Number(process.env.TELEGRAM_PANEL_REFRESH_MS ?? 10_000),
  };
}

function vaultDeps(): HandlerDeps['vault'] {
  if (!vaultService) return undefined;
  const s = vaultService;
  return {
    ops: {
      network: s.network,
      parseAddress: a => parseWithdrawAddress(a, s.network),
      // Wallets are minted by the signer (it pays for the state NFT).
      newVault: async lb => {
        if (!signer?.newVault) throw new Error('wallet creation needs the signer (SIGNER_URL)');
        const r = await signer.newVault(binToHex(lb));
        if (!r.ok) throw new Error(`signer could not create the wallet: ${r.code} ${r.message}`);
        return parseWallet(r.vault);
      },
      budget: v => s.budget(v),
      addresses: p => s.addresses(p),
      toJson: p => s.toJson(p),
      fromJson: j => s.fromJson(j),
      balance: p => s.balance(p),
      previewWithdraw: p => s.previewWithdraw(p),
      withdrawAll: p => s.withdrawAll(p),
    },
    store: { get: getTelegramVault, create: createTelegramVault, remove: deleteTelegramVault },
    sendDocument,
    ...(tradeDeps ? { trade: tradeDeps, userVault, activeWalletId: (u: number) => activeWallet(u)?.id ?? null } : {}),
  };
}

function deps(b: BotIdentity): HandlerDeps {
  return {
    bot: b,
    dryRun: resolveDryRun(process.env.DRY_RUN_TELEGRAM),
    limits: readLimitsFromEnv(),
    send: async (chatId, text, opts) => { await sendMessage(chatId, text, opts); },
    typing: sendTyping,
    getMemberStatus: getChatMemberStatus,
    generate: askMinty,
    store: {
      markUpdateSeen: markTelegramUpdateSeen,
      logMessage: logTelegramMessage,
      recentMessages: getRecentTelegramMessages,
      usage: getTelegramUsage,
      isChatEnabled: isTelegramChatEnabled,
      setChatEnabled: setTelegramChatEnabled,
    },
    vault: vaultDeps(),
    ui: uiDeps(resolveDryRun(process.env.DRY_RUN_TELEGRAM)),
  };
}

function readBody(req: IncomingMessage): Promise<string | null> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        resolve(null);
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
    req.on('error', reject);
  });
}

function respond(res: ServerResponse, status: number): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(status === 200 ? '{"ok":true}' : '{"ok":false}');
}

export async function handleTelegramWebhook(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!telegramEnabled()) return respond(res, 404);
  if (!secretMatches(req.headers['x-telegram-bot-api-secret-token'], process.env.TELEGRAM_WEBHOOK_SECRET!)) {
    return respond(res, 401);
  }

  let update: TgUpdate;
  try {
    const raw = await readBody(req);
    if (raw === null) return respond(res, 413);
    update = JSON.parse(raw) as TgUpdate;
    if (typeof update?.update_id !== 'number') return respond(res, 400);
  } catch {
    return respond(res, 400);
  }

  // Acknowledge right away: an LLM reply takes seconds, and Telegram re-sends
  // an update that isn't acknowledged in time (update_id dedupe covers that too).
  respond(res, 200);

  const b = await getBot();
  if (!b) return;
  handleUpdate(update, deps(b)).catch(err => {
    console.error(`[telegram] Failed to handle update ${update.update_id}: ${err instanceof Error ? err.message : err}`);
  });
}
