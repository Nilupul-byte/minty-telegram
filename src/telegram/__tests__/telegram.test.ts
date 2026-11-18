import { describe, it, expect, vi } from 'vitest';
import { routeMessage, secretMatches, isValidSecretToken, limitExceeded, stripBotMention, DEFAULT_LIMITS } from '../routing.js';
import { handleUpdate, TEXT, type HandlerDeps } from '../handler.js';
import type { TgMessage, TgUpdate } from '../types.js';

const BOT = { id: 999, username: 'MintyBot' };
const ALICE = { id: 1, is_bot: false, first_name: 'Alice', username: 'alice' };
const DM = { id: 1, type: 'private' as const };
const GROUP = { id: -100, type: 'supergroup' as const, title: 'BCH Chat' };

function msg(over: Partial<TgMessage>): TgMessage {
  return { message_id: 10, from: ALICE, chat: DM, date: 0, text: 'hi', ...over };
}

function mention(text: string, at = text.indexOf('@')) {
  return [{ type: 'mention', offset: at, length: '@MintyBot'.length }];
}

describe('routeMessage', () => {
  it('answers any text in a DM', () => {
    expect(routeMessage(msg({ text: 'what is CashTokens?' }), BOT)).toEqual({ kind: 'question', text: 'what is CashTokens?' });
  });

  it('ignores group chatter that does not tag Minty', () => {
    expect(routeMessage(msg({ chat: GROUP, text: 'gm everyone' }), BOT).kind).toBe('ignore');
  });

  it('answers an @mention in a group and strips the mention', () => {
    const text = '@MintyBot how fast are blocks?';
    expect(routeMessage(msg({ chat: GROUP, text, entities: mention(text) }), BOT))
      .toEqual({ kind: 'question', text: 'how fast are blocks?' });
  });

  it('matches the mention case-insensitively', () => {
    const text = 'hey @mintybot fees?';
    expect(routeMessage(msg({ chat: GROUP, text, entities: [{ type: 'mention', offset: 4, length: 9 }] }), BOT).kind).toBe('question');
  });

  it('does not treat a mention of another account as Minty', () => {
    const text = '@MintyBotFan hello';
    expect(routeMessage(msg({ chat: GROUP, text, entities: [{ type: 'mention', offset: 0, length: 12 }] }), BOT).kind).toBe('ignore');
  });

  it('answers a reply to one of Minty\'s messages in a group', () => {
    const replyTo = msg({ from: { id: BOT.id, is_bot: true, first_name: 'Minty' }, chat: GROUP });
    expect(routeMessage(msg({ chat: GROUP, text: 'and the fee?', reply_to_message: replyTo }), BOT).kind).toBe('question');
  });

  it('parses commands, including /cmd@MintyBot', () => {
    const text = '/buy@MintyBot MINTY 0.05';
    expect(routeMessage(msg({ chat: GROUP, text, entities: [{ type: 'bot_command', offset: 0, length: 13 }] }), BOT))
      .toEqual({ kind: 'command', command: 'buy', args: 'MINTY 0.05' });
  });

  it('ignores bare /buy, /start in groups (may be another bot), but not /minty_off', () => {
    const c = (text: string) => msg({ chat: GROUP, text, entities: [{ type: 'bot_command', offset: 0, length: text.split(' ')[0].length }] });
    expect(routeMessage(c('/buy 0.1'), BOT)).toEqual({ kind: 'ignore' });
    expect(routeMessage(c('/start'), BOT)).toEqual({ kind: 'ignore' });
    expect(routeMessage(c('/buy@MintyBot'), BOT)).toMatchObject({ kind: 'command', command: 'buy' });
    expect(routeMessage(c('/minty_off'), BOT)).toMatchObject({ kind: 'command', command: 'minty_off' });
    expect(routeMessage(msg({ text: '/buy', entities: [{ type: 'bot_command', offset: 0, length: 4 }] }), BOT)).toMatchObject({ kind: 'command', command: 'buy' });
  });

  it('ignores a command addressed to another bot', () => {
    const text = '/buy@OtherBot 1';
    expect(routeMessage(msg({ chat: GROUP, text, entities: [{ type: 'bot_command', offset: 0, length: 13 }] }), BOT).kind).toBe('ignore');
  });

  it('ignores messages from bots and channels', () => {
    expect(routeMessage(msg({ from: { id: 5, is_bot: true, first_name: 'b' } }), BOT).kind).toBe('ignore');
    expect(routeMessage(msg({ chat: { id: -5, type: 'channel' } }), BOT).kind).toBe('ignore');
  });

  it('reads a photo caption that tags Minty', () => {
    const caption = '@MintyBot what wallet is this?';
    expect(routeMessage(msg({ chat: GROUP, text: undefined, caption, caption_entities: mention(caption) }), BOT).kind).toBe('question');
  });
});

describe('helpers', () => {
  it('secretMatches only accepts the exact secret', () => {
    expect(secretMatches('abc_123', 'abc_123')).toBe(true);
    expect(secretMatches('abc_124', 'abc_123')).toBe(false);
    expect(secretMatches(undefined, 'abc_123')).toBe(false);
    expect(secretMatches(['abc_123'], 'abc_123')).toBe(false);
    expect(secretMatches('', '')).toBe(false);
  });

  it('validates the secret_token charset Telegram allows', () => {
    expect(isValidSecretToken('Ab-9_x')).toBe(true);
    expect(isValidSecretToken('has space')).toBe(false);
    expect(isValidSecretToken('')).toBe(false);
    expect(isValidSecretToken('x'.repeat(257))).toBe(false);
  });

  it('limitExceeded reports the first broken limit', () => {
    const zero = { userHour: 0, chatHour: 0, chatDay: 0, globalDay: 0 };
    expect(limitExceeded(zero, DEFAULT_LIMITS)).toBeNull();
    expect(limitExceeded({ ...zero, userHour: DEFAULT_LIMITS.userHour }, DEFAULT_LIMITS)).toBe('userHour');
    expect(limitExceeded({ ...zero, globalDay: DEFAULT_LIMITS.globalDay, userHour: 99 }, DEFAULT_LIMITS)).toBe('globalDay');
  });

  it('stripBotMention removes every mention', () => {
    expect(stripBotMention('@MintyBot hi @mintybot there', 'MintyBot')).toBe('hi there');
  });
});

function makeDeps(over: Partial<HandlerDeps> = {}) {
  const sent: Array<{ chatId: number; text: string }> = [];
  const seen = new Set<number>();
  const enabled = new Map<number, boolean>();
  const generate = vi.fn(async () => 'Blocks come about every 10 minutes.');
  const deps: HandlerDeps = {
    bot: BOT,
    dryRun: false,
    limits: DEFAULT_LIMITS,
    send: async (chatId, text) => { sent.push({ chatId, text }); },
    typing: async () => {},
    getMemberStatus: async () => 'member',
    generate,
    store: {
      markUpdateSeen: id => (seen.has(id) ? false : (seen.add(id), true)),
      logMessage: () => {},
      recentMessages: () => [],
      usage: () => ({ userHour: 0, chatHour: 0, chatDay: 0, globalDay: 0 }),
      isChatEnabled: id => enabled.get(id) ?? true,
      setChatEnabled: (id, on) => { enabled.set(id, on); },
    },
    ...over,
  };
  return { deps, sent, generate };
}

const upd = (id: number, m: TgMessage): TgUpdate => ({ update_id: id, message: m });

describe('handleUpdate', () => {
  it('answers a DM question through the LLM', async () => {
    const { deps, sent, generate } = makeDeps();
    await handleUpdate(upd(1, msg({ text: 'block time?' })), deps);
    expect(generate).toHaveBeenCalledOnce();
    expect(sent).toEqual([{ chatId: 1, text: 'Blocks come about every 10 minutes.' }]);
  });

  it('ignores a duplicate update_id', async () => {
    const { deps, sent } = makeDeps();
    await handleUpdate(upd(1, msg({ text: 'a' })), deps);
    await handleUpdate(upd(1, msg({ text: 'a' })), deps);
    expect(sent).toHaveLength(1);
  });

  it('never sends a wallet command to the LLM', async () => {
    const { deps, sent, generate } = makeDeps();
    const cmd = (text: string, chat: TgMessage['chat'] = DM) => msg({ chat, text, entities: [{ type: 'bot_command', offset: 0, length: text.split(' ')[0].length }] });
    await handleUpdate(upd(1, cmd('/buy MINTY 0.05')), deps);
    await handleUpdate(upd(2, cmd('/withdraw@MintyBot', GROUP)), deps);
    expect(generate).not.toHaveBeenCalled();
    expect(sent.map(s => s.text)).toEqual([TEXT.walletNotLive, TEXT.walletInGroup]);
  });

  it('only lets group admins turn Minty off, and stays quiet once off', async () => {
    const off = msg({ chat: GROUP, text: '/minty_off', entities: [{ type: 'bot_command', offset: 0, length: 10 }] });
    const { deps, sent, generate } = makeDeps();
    await handleUpdate(upd(1, off), deps);
    expect(sent.at(-1)?.text).toBe(TEXT.adminOnly);

    deps.getMemberStatus = async () => 'administrator';
    await handleUpdate(upd(2, off), deps);
    expect(sent.at(-1)?.text).toBe(TEXT.disabled);

    const q = '@MintyBot fees?';
    await handleUpdate(upd(3, msg({ chat: GROUP, text: q, entities: mention(q) })), deps);
    expect(generate).not.toHaveBeenCalled();
  });

  it('respects rate limits: silent in groups, a notice in DMs', async () => {
    const full = { userHour: DEFAULT_LIMITS.userHour, chatHour: 0, chatDay: 0, globalDay: 0 };
    const { deps, sent, generate } = makeDeps();
    deps.store.usage = () => full;
    const q = '@MintyBot fees?';
    await handleUpdate(upd(1, msg({ chat: GROUP, text: q, entities: mention(q) })), deps);
    expect(sent).toHaveLength(0);
    await handleUpdate(upd(2, msg({ text: 'fees?' })), deps);
    expect(sent.map(s => s.text)).toEqual([TEXT.rateLimitedDm]);
    expect(generate).not.toHaveBeenCalled();
  });

  it('answers about the quoted message when tagged without a question', async () => {
    const { deps, generate } = makeDeps();
    const bob = { id: 2, is_bot: false, first_name: 'Bob' };
    const text = '@MintyBot';
    await handleUpdate(upd(1, msg({
      chat: GROUP, text, entities: mention(text),
      reply_to_message: msg({ from: bob, chat: GROUP, text: 'BCH blocks are 1MB right?' }),
    })), deps);
    expect(generate).toHaveBeenCalledWith(expect.objectContaining({
      question: '', quoted: { name: 'Bob', text: 'BCH blocks are 1MB right?' },
    }));
  });

  it('does not send anything in dry run', async () => {
    const { deps, sent, generate } = makeDeps({ dryRun: true });
    await handleUpdate(upd(1, msg({ text: 'hi' })), deps);
    expect(generate).toHaveBeenCalledOnce();
    expect(sent).toHaveLength(0);
  });
});
