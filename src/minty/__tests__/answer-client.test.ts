import { describe, it, expect, vi } from 'vitest';
import { mintyAnswerFromEnv, MINTY_OFFLINE_REPLY } from '../answer-client.js';

const KEY = 'k'.repeat(40);
const req = { question: 'what is cashtokens?', askerName: 'Alex', isGroup: true, context: [{ role: 'user' as const, name: 'Bob', text: 'hi' }], quoted: null };

describe('Minty answer client', () => {
  it('posts the question with the shared key and returns Minty\'s reply', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ reply: 'CashTokens are native tokens on BCH.' }), { status: 200 }));
    const ask = mintyAnswerFromEnv({ MINTY_ANSWER_URL: 'http://minty:3002/', MINTY_ANSWER_KEY: KEY }, f as unknown as typeof fetch);
    expect(await ask(req)).toBe('CashTokens are native tokens on BCH.');
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://minty:3002/api/telegram/answer');
    expect((init.headers as Record<string, string>)['X-Answer-Key']).toBe(KEY);
    expect(JSON.parse(init.body as string)).toMatchObject({ question: 'what is cashtokens?', isGroup: true });
  });

  it('falls back to a short offline reply: not configured, error status, network failure, bad JSON', async () => {
    expect(await mintyAnswerFromEnv({})(req)).toBe(MINTY_OFFLINE_REPLY);
    expect(await mintyAnswerFromEnv({ MINTY_ANSWER_URL: 'http://m', MINTY_ANSWER_KEY: 'short' })(req)).toBe(MINTY_OFFLINE_REPLY);
    const env = { MINTY_ANSWER_URL: 'http://m', MINTY_ANSWER_KEY: KEY };
    expect(await mintyAnswerFromEnv(env, (async () => new Response('no', { status: 401 })) as unknown as typeof fetch)(req)).toBe(MINTY_OFFLINE_REPLY);
    expect(await mintyAnswerFromEnv(env, (async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch)(req)).toBe(MINTY_OFFLINE_REPLY);
    expect(await mintyAnswerFromEnv(env, (async () => new Response('{"nope":1}', { status: 200 })) as unknown as typeof fetch)(req)).toBe(MINTY_OFFLINE_REPLY);
  });
});
