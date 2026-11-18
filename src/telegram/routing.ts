// Pure routing logic for the Telegram adapter: no network, no DB, no LLM.
// Decides what an incoming message is (a question for Minty, a command, or
// something to ignore) so the rules can be unit-tested on their own.
import { createHash, timingSafeEqual } from 'node:crypto';
import type { BotIdentity, TgMessage, TgMessageEntity } from './types.js';

export type Route =
  | { kind: 'ignore' }
  | { kind: 'command'; command: string; args: string }
  | { kind: 'question'; text: string };

// Phase 2 (MintyVault) commands. They are recognized now so a group gets
// "DM me" and a DM gets "not live yet" instead of an LLM answer that might
// sound like a trade happened.
export const WALLET_COMMANDS = new Set(['tokens', 'price', 'confirm', 'limit', 'dip', 'tp', 'stop', 'orders', 'cancel', 'vault', 'deposit', 'balance', 'buy', 'sell', 'withdraw', 'tier', 'limits']);

export function isGroup(msg: TgMessage): boolean {
  return msg.chat.type === 'group' || msg.chat.type === 'supergroup';
}

function messageText(msg: TgMessage): { text: string; entities: TgMessageEntity[] } {
  if (msg.text !== undefined) return { text: msg.text, entities: msg.entities ?? [] };
  return { text: msg.caption ?? '', entities: msg.caption_entities ?? [] };
}

// Entity offsets are UTF-16 code units, which is what JS string indexing uses.
function entityText(text: string, e: TgMessageEntity): string {
  return text.slice(e.offset, e.offset + e.length);
}

export function stripBotMention(text: string, username: string): string {
  const escaped = username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text.replace(new RegExp(`@${escaped}\\b`, 'gi'), ' ').replace(/\s+/g, ' ').trim();
}

/** Commands Minty answers in groups without "@MintyBot": names no other bot uses. */
export const GROUP_BARE_COMMANDS = new Set(['minty_on', 'minty_off']);

export function routeMessage(msg: TgMessage, bot: BotIdentity): Route {
  if (!msg.from || msg.from.is_bot) return { kind: 'ignore' };
  if (msg.chat.type === 'channel') return { kind: 'ignore' };

  const { text, entities } = messageText(msg);
  const botName = bot.username.toLowerCase();

  // Commands: only a bot_command entity at the very start counts, and
  // "/cmd@OtherBot" is someone else's command.
  const first = entities[0];
  if (first && first.type === 'bot_command' && first.offset === 0) {
    const raw = entityText(text, first).slice(1);
    const [name, target] = raw.split('@');
    if (target && target.toLowerCase() !== botName) return { kind: 'ignore' };
    // In groups, a bare "/buy" or "/start" may be for another bot (trading and
    // buy-alert bots use the same names). Only Minty's own uniquely named
    // commands work bare; everything else needs "/cmd@MintyBot".
    if (!target && isGroup(msg) && !GROUP_BARE_COMMANDS.has(name.toLowerCase())) return { kind: 'ignore' };
    return { kind: 'command', command: name.toLowerCase(), args: text.slice(first.length).trim() };
  }

  if (!isGroup(msg)) {
    const t = text.trim();
    return t ? { kind: 'question', text: t } : { kind: 'ignore' };
  }

  // Groups: only answer an @mention of Minty or a reply to one of her messages.
  const mentioned = entities.some(e =>
    (e.type === 'mention' && entityText(text, e).toLowerCase() === `@${botName}`) ||
    (e.type === 'text_mention' && e.user?.id === bot.id),
  );
  const repliedToBot = msg.reply_to_message?.from?.id === bot.id;
  if (!mentioned && !repliedToBot) return { kind: 'ignore' };

  return { kind: 'question', text: stripBotMention(text, bot.username) };
}

// Constant-time compare of the X-Telegram-Bot-Api-Secret-Token header.
// Hashing first makes both sides the same length, which timingSafeEqual needs.
export function secretMatches(provided: string | string[] | undefined, expected: string): boolean {
  if (typeof provided !== 'string' || !expected) return false;
  const a = createHash('sha256').update(provided).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

// Telegram's secret_token allows 1-256 chars of A-Z, a-z, 0-9, _ and -.
export function isValidSecretToken(s: string | undefined): s is string {
  return !!s && /^[A-Za-z0-9_-]{1,256}$/.test(s);
}

export interface UsageCounts {
  userHour: number;
  chatHour: number;
  chatDay: number;
  globalDay: number;
}

export type Limits = UsageCounts;

export const DEFAULT_LIMITS: Limits = {
  userHour: 8,
  chatHour: 30,
  chatDay: 150,
  globalDay: 2000,
};

// Which limit (if any) answering one more question would break.
export function limitExceeded(used: UsageCounts, limits: Limits): keyof UsageCounts | null {
  for (const key of ['globalDay', 'chatDay', 'chatHour', 'userHour'] as const) {
    if (used[key] >= limits[key]) return key;
  }
  return null;
}

export function readLimitsFromEnv(env: NodeJS.ProcessEnv = process.env): Limits {
  const num = (v: string | undefined, fallback: number) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
  };
  return {
    userHour: num(env.TELEGRAM_LIMIT_USER_HOUR, DEFAULT_LIMITS.userHour),
    chatHour: num(env.TELEGRAM_LIMIT_CHAT_HOUR, DEFAULT_LIMITS.chatHour),
    chatDay: num(env.TELEGRAM_LIMIT_CHAT_DAY, DEFAULT_LIMITS.chatDay),
    globalDay: num(env.TELEGRAM_LIMIT_GLOBAL_DAY, DEFAULT_LIMITS.globalDay),
  };
}

export const TELEGRAM_MAX_MESSAGE = 4096;

export function truncateForTelegram(text: string): string {
  if (text.length <= TELEGRAM_MAX_MESSAGE) return text;
  return text.slice(0, TELEGRAM_MAX_MESSAGE - 1).trimEnd() + '…';
}

export function displayName(user: { first_name: string; last_name?: string; username?: string }): string {
  return user.username ? `@${user.username}` : [user.first_name, user.last_name].filter(Boolean).join(' ');
}
