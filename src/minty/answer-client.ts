// Questions for Minty (group mentions, DM questions) are answered by the Minty
// X agent's backend, so her persona, BCH knowledge and live stats live in ONE
// place (the Minty repo). This bot only forwards the question and recent chat
// context to POST {MINTY_ANSWER_URL}/api/telegram/answer, authenticated with a
// shared key. Trading never goes through Minty.
//
// If Minty is unreachable the bot says so briefly instead of going silent;
// wallets and trading keep working either way.

export interface TelegramContextLine {
  role: 'user' | 'minty';
  name: string | null;
  text: string;
}

export interface AnswerRequest {
  question: string;
  askerName: string;
  isGroup: boolean;
  context: TelegramContextLine[];
  quoted?: { name: string | null; text: string } | null;
}

export const MINTY_OFFLINE_REPLY = "I can't answer questions right this moment, try again in a bit. Your Smart Wallet and trading still work: send /start in a DM.";

export function mintyAnswerFromEnv(env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch) {
  const url = env.MINTY_ANSWER_URL?.replace(/\/$/, '');
  const key = env.MINTY_ANSWER_KEY;
  if (!url || !key || key.length < 32) {
    console.warn('[minty] MINTY_ANSWER_URL / MINTY_ANSWER_KEY (32+ chars) not set: questions get the offline reply');
  }
  return async (req: AnswerRequest): Promise<string> => {
    if (!url || !key || key.length < 32) return MINTY_OFFLINE_REPLY;
    try {
      const r = await fetchImpl(`${url}/api/telegram/answer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Answer-Key': key },
        body: JSON.stringify(req),
        signal: AbortSignal.timeout(45_000),
      });
      if (!r.ok) { console.error(`[minty] answer endpoint returned ${r.status}`); return MINTY_OFFLINE_REPLY; }
      const j = await r.json() as { reply?: unknown };
      return typeof j.reply === 'string' ? j.reply : MINTY_OFFLINE_REPLY;
    } catch (err) {
      console.error('[minty] answer endpoint unreachable:', err instanceof Error ? err.message : err);
      return MINTY_OFFLINE_REPLY;
    }
  };
}
