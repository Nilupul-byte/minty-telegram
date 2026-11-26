// Thin Telegram Bot API client (plain fetch, no SDK dependency).
// The bot token is part of every request URL, so errors raised here never
// include the URL: only the method name and Telegram's own description.
import type { BotIdentity, InlineKeyboard } from './types.js';
import { truncateForTelegram } from './routing.js';

const API_BASE = 'https://api.telegram.org';
const TIMEOUT_MS = 10_000;
/** File uploads (rescue files) take longer than plain calls; a timeout here can still mean it arrived. */
const UPLOAD_TIMEOUT_MS = 30_000;

export class TelegramApiError extends Error {
  constructor(public method: string, public code: number | undefined, description: string) {
    super(`Telegram ${method} failed${code ? ` (${code})` : ''}: ${description}`);
  }
}

function token(): string {
  const t = process.env.TELEGRAM_BOT_TOKEN;
  if (!t) throw new Error('TELEGRAM_BOT_TOKEN is not set');
  return t;
}

export async function tgCall<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE}/bot${token()}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    // Network/timeout errors from fetch don't carry the URL in their message,
    // but keep it generic anyway.
    throw new TelegramApiError(method, undefined, err instanceof Error ? err.name : 'network error');
  }
  const body = (await res.json().catch(() => null)) as { ok: boolean; result?: T; description?: string; error_code?: number } | null;
  if (!body || !body.ok) {
    throw new TelegramApiError(method, body?.error_code ?? res.status, body?.description ?? 'no response body');
  }
  return body.result as T;
}

export async function getMe(): Promise<BotIdentity> {
  const me = await tgCall<{ id: number; username?: string }>('getMe');
  if (!me.username) throw new Error('getMe returned no username');
  return { id: me.id, username: me.username };
}

export interface SendOptions {
  replyToMessageId?: number;
  messageThreadId?: number;
}

// Always plain text (no parse_mode). Telegram silently drops a Markdown/HTML
// message with an unescaped special character, and model output can contain
// any of them, so formatting is not worth that failure mode.
export async function sendMessage(chatId: number, text: string, opts: SendOptions = {}): Promise<{ message_id: number }> {
  return tgCall('sendMessage', {
    chat_id: chatId,
    text: truncateForTelegram(text),
    ...(opts.messageThreadId ? { message_thread_id: opts.messageThreadId } : {}),
    ...(opts.replyToMessageId
      ? { reply_parameters: { message_id: opts.replyToMessageId, allow_sending_without_reply: true } }
      : {}),
    link_preview_options: { is_disabled: true },
  });
}

export async function sendTyping(chatId: number, messageThreadId?: number): Promise<void> {
  await tgCall('sendChatAction', {
    chat_id: chatId,
    action: 'typing',
    ...(messageThreadId ? { message_thread_id: messageThreadId } : {}),
  }).catch(() => undefined); // cosmetic only
}

export async function getChatMemberStatus(chatId: number, userId: number): Promise<string> {
  const m = await tgCall<{ status: string }>('getChatMember', { chat_id: chatId, user_id: userId });
  return m.status; // 'creator' | 'administrator' | 'member' | 'restricted' | 'left' | 'kicked'
}

/** Sends a small text file (e.g. vault.json) as a document. Multipart upload, same token-safe errors. */
export async function sendDocument(chatId: number, filename: string, content: string, caption?: string): Promise<void> {
  const form = new FormData();
  form.set('chat_id', String(chatId));
  form.set('document', new Blob([content], { type: 'application/json' }), filename);
  if (caption) form.set('caption', truncateForTelegram(caption).slice(0, 1024));
  let res: Response;
  try {
    res = await fetch(`${API_BASE}/bot${token()}/sendDocument`, { method: 'POST', body: form, signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS) });
  } catch (err) {
    throw new TelegramApiError('sendDocument', undefined, err instanceof Error ? err.name : 'network error');
  }
  const body = (await res.json().catch(() => null)) as { ok: boolean; description?: string; error_code?: number } | null;
  if (!body || !body.ok) throw new TelegramApiError('sendDocument', body?.error_code ?? res.status, body?.description ?? 'no response body');
}

async function upload<T>(method: string, form: FormData): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE}/bot${token()}/${method}`, { method: 'POST', body: form, signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS) });
  } catch (err) {
    throw new TelegramApiError(method, undefined, err instanceof Error ? err.name : 'network error');
  }
  const body = (await res.json().catch(() => null)) as { ok: boolean; result?: T; description?: string; error_code?: number } | null;
  if (!body || !body.ok) throw new TelegramApiError(method, body?.error_code ?? res.status, body?.description ?? 'no response body');
  return body.result as T;
}

/** A PNG with an HTML caption and buttons (the 📊 chart). */
export async function sendPhoto(chatId: number, png: Uint8Array, captionHtml: string, o: PanelOptions = {}): Promise<{ message_id: number }> {
  const form = new FormData();
  form.set('chat_id', String(chatId));
  form.set('photo', new Blob([new Uint8Array(png)], { type: 'image/png' }), 'chart.png');
  form.set('caption', captionHtml.slice(0, 1024));
  form.set('parse_mode', 'HTML');
  const markup = replyMarkup(o, true);
  if (markup) form.set('reply_markup', JSON.stringify(markup));
  return upload('sendPhoto', form);
}

/** Swaps the picture and caption of a photo message in place (chart range buttons). */
export async function editPhoto(chatId: number, messageId: number, png: Uint8Array, captionHtml: string, o: PanelOptions = {}): Promise<void> {
  const form = new FormData();
  form.set('chat_id', String(chatId));
  form.set('message_id', String(messageId));
  form.set('media', JSON.stringify({ type: 'photo', media: 'attach://chart', caption: captionHtml.slice(0, 1024), parse_mode: 'HTML' }));
  form.set('chart', new Blob([new Uint8Array(png)], { type: 'image/png' }), 'chart.png');
  const markup = replyMarkup(o, true);
  if (markup) form.set('reply_markup', JSON.stringify(markup));
  try {
    await upload('editMessageMedia', form);
  } catch (err) {
    if (err instanceof TelegramApiError && /message is not modified/i.test(err.message)) return;
    throw err;
  }
}

// ---- Interactive panels (button UI) ----
// Panels are our own fixed text with HTML formatting (addresses in <code> so
// they copy on tap). Every dynamic value is escaped with escapeHtml().
// LLM answers never go through these: they stay plain text (sendMessage).

export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export interface PanelOptions {
  keyboard?: InlineKeyboard;
  /** Ask the user to type a reply (custom amount, address...). */
  forceReply?: { placeholder: string };
}

function replyMarkup(o: PanelOptions, plain = false) {
  // No grey hint by default: Telegram clients keep showing it after the answer. Questions carry their own example.
  if (o.forceReply) return { force_reply: true, ...(o.forceReply.placeholder ? { input_field_placeholder: o.forceReply.placeholder.slice(0, 64) } : {}) };
  if (o.keyboard) return { inline_keyboard: plain ? o.keyboard.map(r => r.map(({ style: _s, ...b }) => b)) : o.keyboard };
  return undefined;
}

// Button colors (`style`, Bot API 9.4) are cosmetic: if Telegram ever rejects
// a keyboard, retry the same panel once without them instead of showing nothing.
const KEYBOARD_ERROR = /button|keyboard|reply markup|style/i;
let colorsRejected = false;

export async function sendPanel(chatId: number, html: string, o: PanelOptions = {}): Promise<{ message_id: number }> {
  const send = (plain: boolean) => {
    const markup = replyMarkup(o, plain);
    return tgCall<{ message_id: number }>('sendMessage', {
      chat_id: chatId,
      text: truncateForTelegram(html),
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      ...(markup ? { reply_markup: markup } : {}),
    });
  };
  try {
    return await send(colorsRejected);
  } catch (err) {
    if (colorsRejected || !o.keyboard || !(err instanceof TelegramApiError) || !KEYBOARD_ERROR.test(err.message)) throw err;
    console.warn(`[telegram] keyboard rejected (${err.message}); sending without button colors from now on`);
    colorsRejected = true;
    return send(true);
  }
}

export async function editPanel(chatId: number, messageId: number, html: string, o: PanelOptions = {}): Promise<void> {
  const edit = (plain: boolean) => {
    const markup = replyMarkup(o, plain);
    return tgCall('editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text: truncateForTelegram(html),
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      ...(markup ? { reply_markup: markup } : {}),
    });
  };
  try {
    await edit(colorsRejected);
  } catch (err) {
    // Re-rendering an unchanged panel (e.g. Refresh with no news) is not an error.
    if (err instanceof TelegramApiError && /message is not modified/i.test(err.message)) return;
    if (colorsRejected || !o.keyboard || !(err instanceof TelegramApiError) || !KEYBOARD_ERROR.test(err.message)) throw err;
    colorsRejected = true;
    await edit(true).catch(e => { if (!(e instanceof TelegramApiError && /not modified/i.test(e.message))) throw e; });
  }
}

export async function answerCallback(callbackQueryId: string, text?: string, alert = false): Promise<void> {
  await tgCall('answerCallbackQuery', { callback_query_id: callbackQueryId, ...(text ? { text: text.slice(0, 190), show_alert: alert } : {}) })
    .catch(() => undefined); // cosmetic: the spinner on the button stops either way after a while
}

export async function deletePanel(chatId: number, messageId: number): Promise<void> {
  await tgCall('deleteMessage', { chat_id: chatId, message_id: messageId }).catch(() => undefined); // already gone is fine
}
