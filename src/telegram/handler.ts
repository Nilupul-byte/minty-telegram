// Handles one Telegram update. Two strictly separate paths:
//  - questions go to Minty (her backend answers, see src/minty/answer-client.ts), which can only talk;
//  - commands are plain code. Wallet commands (Phase 2) are recognized here
//    but are not live, and the LLM is never asked to run one.
import { net } from '../network.js';
import type { BotIdentity, TgMessage, TgUpdate } from './types.js';
import {
  routeMessage, isGroup, WALLET_COMMANDS, limitExceeded, displayName, type Limits, type UsageCounts,
} from './routing.js';
import type { TelegramContextLine } from '../minty/answer-client.js';
import { handleVaultCommand, VAULT_COMMANDS, VAULT_TEXT, type VaultOps, type VaultStore } from './vault-commands.js';
import { handleTradeCommand, TRADE_COMMANDS, type TradeDeps, type UserVault } from './trade-commands.js';
import { ackTapEarly, handleUiCallback, handleUiCommand, handleUiText, type UiDeps } from './ui.js';

export interface HandlerDeps {
  bot: BotIdentity;
  dryRun: boolean;
  limits: Limits;
  send(chatId: number, text: string, opts: { replyToMessageId?: number; messageThreadId?: number }): Promise<void>;
  typing(chatId: number, messageThreadId?: number): Promise<void>;
  getMemberStatus(chatId: number, userId: number): Promise<string>;
  generate(args: {
    question: string; askerName: string; isGroup: boolean; context: TelegramContextLine[];
    quoted?: { name: string | null; text: string } | null;
  }): Promise<string>;
  store: {
    markUpdateSeen(updateId: number): boolean;
    logMessage(m: { chatId: number; messageId: number | null; fromId: number | null; fromName: string | null; role: 'user' | 'minty'; text: string; dryRun: boolean }): void;
    recentMessages(chatId: number, n: number): Array<{ role: 'user' | 'minty'; from_name: string | null; text: string }>;
    usage(chatId: number, fromId: number): UsageCounts;
    isChatEnabled(chatId: number): boolean;
    setChatEnabled(chatId: number, enabled: boolean, title: string | null): void;
  };
  /** Vault commands. Absent = wallet commands answer "not live yet". */
  vault?: {
    ops: VaultOps;
    store: VaultStore;
    sendDocument(chatId: number, filename: string, content: string, caption: string): Promise<void>;
    /** Trading (quotes, signer, orders). Absent = /buy and /sell say "not built yet". */
    trade?: TradeDeps;
    userVault?(userId: number, walletId?: number | null): UserVault | null;
    /** The active wallet's id: text-command orders are tied to it, so switching wallets never redirects them. */
    activeWalletId?(userId: number): number | null;
  };
  /** Button UI (Smart Wallets). Absent = text commands only. */
  ui?: UiDeps;
}

// A user's vault requests run one after another, never in parallel: a
// double-tapped /withdraw confirm would otherwise race two sweeps of the same
// coins. Queued, not rejected: Telegram redelivers a backlog (e.g. after the
// webhook was down) as a burst of parallel requests, and each one must run.
//
// Watchdog: a job that never settles (e.g. a request on a dead connection)
// must not freeze that user forever. After QUEUE_WAIT_MS the next job runs
// anyway. That is far longer than any real job (calls carry their own
// timeouts), so it only fires on a hang. Seen live on mainnet 2026-11-21.
const vaultQueue = new Map<number, Promise<void>>();
export const QUEUE_WAIT_MS = 120_000;

export function enqueueForUser(userId: number, job: () => Promise<void>, waitMs = QUEUE_WAIT_MS): Promise<void> {
  const prev = vaultQueue.get(userId) ?? Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const watchdog = new Promise<void>(resolve => {
    timer = setTimeout(() => { console.error(`[telegram] user ${userId}: previous job still running after ${waitMs / 1000}s, not waiting any longer`); resolve(); }, waitMs);
  });
  const ready = Promise.race([prev.then(() => undefined, () => undefined), watchdog]).finally(() => clearTimeout(timer));
  const next = ready.then(job);
  vaultQueue.set(userId, next);
  void next.finally(() => { if (vaultQueue.get(userId) === next) vaultQueue.delete(userId); });
  return next;
}

/** enqueueForUser for jobs that return a value. */
function enqueueForUserValue<T>(userId: number, job: () => Promise<T>): Promise<T> {
  let out!: T;
  return enqueueForUser(userId, async () => { out = await job(); }).then(() => out);
}

const CONTEXT_MESSAGES = 15;
const MAX_QUESTION_CHARS = 2000;

export const TEXT = {
  startDm: `Hi, I'm Minty. I cover Bitcoin Cash. Ask me anything about BCH, CashTokens, wallets or the ecosystem.

In groups, tag me or reply to one of my messages and I'll answer.

Trading from chat (a personal non-custodial vault) is in development and not live yet. I will never ask for your seed phrase or private key.`,
  helpGroup: `Tag me or reply to one of my messages with a question about Bitcoin Cash. Group admins can turn me off here with /minty_off and back on with /minty_on.`,
  walletInGroup: `DM me for anything wallet-related. I don't handle funds in groups.`,
  walletNotLive: `Chat trading isn't live yet. It's coming as a personal non-custodial vault: funds can only ever be withdrawn to your own address. For now you can just ask me questions about BCH.`,
  emptyMention: `Hey. Ask me something about Bitcoin Cash and I'll answer.`,
  rateLimitedDm: `You've asked a lot in the last hour. Give me a little while and ask again.`,
  adminOnly: `Only group admins can do that.`,
  disabled: `OK, I'll stay quiet in this group. An admin can turn me back on with /minty_on.`,
  enabled: `I'm on in this group. Tag me with a BCH question any time.`,
  unknownDm: `I don't know that command. Just ask me a question about BCH.`,
  uiError: `Something went wrong on my side. Send /start to pick up where you left off.`,
  get vaultTestDm() { return net().testCoins ? `\n\nVault test (chipnet, test coins only): /vault` : `\n\nYour Smart Wallet: /vault`; },
  get tradingDm() {
    const t = net().testCoins ? 'TEST' : 'TOKEN';
    return `\n\nTrading from your vault (${net().network}):
/tokens, /price ${t}
/buy ${t} 0.001   (I reply with a quote, then you send /confirm)
/sell ${t} 25%    (same: quote, then /confirm)
/limit buy ${t} 0.001 -10%
/limit sell ${t} 25% +30%   (on-chain take-profit)
/dip ${t} 0.001 10,25,50   (buy ladder)
/tp ${t} 25% 25,50,100     (take-profit ladder)
/orders, /cancel <id|all>`;
  },
};

async function reply(deps: HandlerDeps, msg: TgMessage, text: string): Promise<void> {
  if (deps.dryRun) {
    console.log(`[telegram] DRY RUN reply to chat ${msg.chat.id}: ${text}`);
    return;
  }
  await deps.send(msg.chat.id, text, {
    replyToMessageId: msg.message_id,
    messageThreadId: msg.is_topic_message ? msg.message_thread_id : undefined,
  });
}

async function runVaultCommand(deps: HandlerDeps, msg: TgMessage, command: string, args: string): Promise<void> {
  const v = deps.vault!;
  const userId = msg.from!.id;
  return enqueueForUser(userId, async () => {
    try {
      if (!deps.dryRun) await deps.typing(msg.chat.id);
      // One wallet for the whole command: the quote, the placement and the order row.
      const activeId = v.activeWalletId?.(userId) ?? null;
      const r = v.trade && v.userVault && TRADE_COMMANDS.has(command)
        ? { text: await handleTradeCommand(v.trade, { userId, chatId: msg.chat.id, command, args, walletId: activeId, vault: v.userVault(userId, activeId) }) }
        : await handleVaultCommand(v.ops, v.store, { userId, command, args });
      await reply(deps, msg, r.text);
      if (r.document) {
        if (deps.dryRun) console.log(`[telegram] DRY RUN document ${r.document.filename} to chat ${msg.chat.id}`);
        else await v.sendDocument(msg.chat.id, r.document.filename, r.document.content, r.document.caption);
      }
    } catch (err) {
      // Log the real error, show a clean message (never raw Electrum/SDK text).
      console.error(`[telegram] vault /${command} failed for user ${userId}:`, err);
      await reply(deps, msg, VAULT_TEXT.chainError).catch(() => undefined);
    }
  });
}

async function handleCommand(deps: HandlerDeps, msg: TgMessage, command: string, args = ''): Promise<void> {
  const group = isGroup(msg);

  if (WALLET_COMMANDS.has(command)) {
    if (group) await reply(deps, msg, TEXT.walletInGroup);
    else if (deps.vault && msg.from && (VAULT_COMMANDS.has(command) || (deps.vault.trade && TRADE_COMMANDS.has(command)))) await runVaultCommand(deps, msg, command, args);
    else await reply(deps, msg, TEXT.walletNotLive);
    return;
  }

  switch (command) {
    case 'start':
    case 'help':
      await reply(deps, msg, group ? TEXT.helpGroup : TEXT.startDm + (deps.vault ? TEXT.vaultTestDm : '') + (deps.vault?.trade ? TEXT.tradingDm : ''));
      return;
    case 'minty_on':
    case 'minty_off': {
      if (!group || !msg.from) return;
      const status = await deps.getMemberStatus(msg.chat.id, msg.from.id);
      if (status !== 'creator' && status !== 'administrator') {
        await reply(deps, msg, TEXT.adminOnly);
        return;
      }
      const enable = command === 'minty_on';
      deps.store.setChatEnabled(msg.chat.id, enable, msg.chat.title ?? null);
      await reply(deps, msg, enable ? TEXT.enabled : TEXT.disabled);
      return;
    }
    default:
      // Unknown commands are ignored in groups (they're probably for another bot).
      if (!group) await reply(deps, msg, TEXT.unknownDm);
  }
}

async function handleQuestion(deps: HandlerDeps, msg: TgMessage, question: string): Promise<void> {
  const from = msg.from!;
  const group = isGroup(msg);
  if (group && !deps.store.isChatEnabled(msg.chat.id)) return;

  // Quoted message: when someone replies to another person's message and
  // tags Minty, that message is what they're asking about.
  const quotedMsg = msg.reply_to_message;
  const quotedText = quotedMsg && quotedMsg.from?.id !== deps.bot.id ? (quotedMsg.text ?? quotedMsg.caption ?? '').trim() : '';
  const quoted = quotedText ? { name: quotedMsg?.from ? displayName(quotedMsg.from) : null, text: quotedText.slice(0, MAX_QUESTION_CHARS) } : null;

  if (!question && !quoted) {
    await reply(deps, msg, TEXT.emptyMention);
    return;
  }

  const over = limitExceeded(deps.store.usage(msg.chat.id, from.id), deps.limits);
  if (over) {
    console.warn(`[telegram] Rate limit ${over} hit (chat ${msg.chat.id}, user ${from.id}), not replying`);
    // A notice in a DM is helpful; in a group it would just add noise.
    if (!group && over === 'userHour') await reply(deps, msg, TEXT.rateLimitedDm);
    return;
  }

  const context = deps.store.recentMessages(msg.chat.id, CONTEXT_MESSAGES)
    .map(r => ({ role: r.role, name: r.from_name, text: r.text }));
  const askerName = displayName(from);
  const text = question.slice(0, MAX_QUESTION_CHARS);

  // Logged before the LLM call so a failing call still counts against limits.
  deps.store.logMessage({
    chatId: msg.chat.id, messageId: msg.message_id, fromId: from.id, fromName: askerName,
    role: 'user', text: text || `(reply to: ${quoted?.text.slice(0, 200)})`, dryRun: deps.dryRun,
  });

  if (!deps.dryRun) await deps.typing(msg.chat.id, msg.is_topic_message ? msg.message_thread_id : undefined);
  const answer = await deps.generate({ question: text, askerName, isGroup: group, context, quoted });
  if (!answer) return;

  await reply(deps, msg, answer);
  deps.store.logMessage({
    chatId: msg.chat.id, messageId: null, fromId: deps.bot.id, fromName: 'Minty',
    role: 'minty', text: answer, dryRun: deps.dryRun,
  });
}

export async function handleUpdate(update: TgUpdate, deps: HandlerDeps): Promise<void> {
  if (update.callback_query) {
    const q = update.callback_query;
    if (!deps.store.markUpdateSeen(update.update_id)) return;
    if (!deps.ui) return;
    const ui = deps.ui;
    ackTapEarly(ui, q); // stop the button spinner now for plain navigation taps
    return enqueueForUser(q.from.id, () => handleUiCallback(ui, q).catch(async err => {
      console.error(`[telegram] button ${q.data} failed for user ${q.from.id}:`, err);
      await ui.io.answer(q.id, 'Something went wrong, try again.', true).catch(() => undefined);
    }));
  }
  const msg = update.message;
  if (!msg) return;
  if (!deps.store.markUpdateSeen(update.update_id)) return; // Telegram retry

  const route = routeMessage(msg, deps.bot);
  if (route.kind === 'ignore') return;
  const ui = deps.ui;
  if (ui && msg.from && !isGroup(msg)) {
    // DMs: the button UI gets first look at commands, prompt answers and pasted tokens.
    const handled = await enqueueForUserValue(msg.from.id, async () => {
      try {
        return route.kind === 'command' ? await handleUiCommand(ui, msg, route.command, route.args) : await handleUiText(ui, msg);
      } catch (err) {
        console.error('[telegram] UI failed:', err);
        await reply(deps, msg, TEXT.uiError).catch(() => undefined);
        return true;
      }
    });
    if (handled) return;
  }
  if (route.kind === 'command') return handleCommand(deps, msg, route.command, route.args);
  return handleQuestion(deps, msg, route.text);
}
