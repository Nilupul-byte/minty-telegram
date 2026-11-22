// Responsiveness: shared pool reads (bot) and early tap acknowledgement.
// Seen live on mainnet 2026-11-22: the Buy list read ~340 pool coins one by
// one (15-40 s) and taps queued behind it for minutes.
import { describe, it, expect, vi } from 'vitest';
import { Market } from '../vault/market.js';
import { ackTapEarly, type UiDeps } from '../telegram/ui.js';
import type { TgCallbackQuery } from '../telegram/types.js';

const CAT = 'aa'.repeat(32);
type Reader = { readPools(c: string): Promise<unknown[]> };

function market(poolCacheMs?: number) {
  const m = new Market({ network: 'chipnet', provider: {} as never, poolCacheMs });
  let n = 0;
  const read = vi.spyOn(m as unknown as Reader, 'readPools').mockImplementation(async () => { n++; await new Promise(r => setTimeout(r, 5)); return [{ n }]; });
  return { m, read };
}

describe('Market pool cache', () => {
  it('bot: callers at the same time share one read, and a recent read is reused', async () => {
    const { m, read } = market(15_000);
    const [a, b] = await Promise.all([m.pools(CAT), m.pools(CAT)]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(a).toBe(b);
    await m.pools(CAT);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("bot: 'fresh' (maxAge 0) always reads the chain, and refreshes the cache", async () => {
    const { m, read } = market(15_000);
    await m.pools(CAT);
    const fresh = await m.pools(CAT, 0);
    expect(read).toHaveBeenCalledTimes(2);
    expect(await m.pools(CAT)).toBe(fresh);
  });

  it('signer (no poolCacheMs): every call reads the chain', async () => {
    const { m, read } = market();
    await Promise.all([m.pools(CAT), m.pools(CAT)]);
    await m.pools(CAT);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('display: an older cached read comes back at once and is refreshed in the background', async () => {
    const { m, read } = market(15_000);
    const first = await m.pools(CAT);
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 60_000); // past poolCacheMs, within the display window
    expect(await m.poolsForDisplay(CAT)).toBe(first);
    expect(read).toHaveBeenCalledTimes(2); // background refresh started
    vi.restoreAllMocks();
  });
});

describe('early tap acknowledgement', () => {
  const q = (data: string): TgCallbackQuery => ({ id: `q-${data}`, from: { id: 1 }, data } as TgCallbackQuery);
  const deps = () => { const answer = vi.fn().mockResolvedValue(undefined); return { d: { io: { answer } } as unknown as UiDeps, answer }; };

  it.each(['h', 'b', 's', 'w', 'o', 'p:3', 'n:12', 'd:4', 't:o:2', 't:r', 'l', 'l:k:tp', 'l:g:1'])('answers navigation tap %s at once', data => {
    const { d, answer } = deps();
    ackTapEarly(d, q(data));
    expect(answer).toHaveBeenCalledWith(`q-${data}`);
  });

  it.each(['t:q:1', 't:s:5000', 'o:c:3', 'o:ca', 'x:go', 'l:c', 'w:n', 'del', 't:x'])('leaves %s to the handler (it shows a toast or acts)', data => {
    const { d, answer } = deps();
    ackTapEarly(d, q(data));
    expect(answer).not.toHaveBeenCalled();
  });
});
