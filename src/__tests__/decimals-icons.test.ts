// Token decimals (display only; raw units stay internal) and token icons.
import { describe, it, expect } from 'vitest';
import { fmtTokens, parseTokenAmount, perWholeToken } from '../telegram/trade-parse.js';
import { metaFromIndexer } from '../vault/market.js';
import { safeIconUrl } from '../telegram/icons.js';
import { tokenEmoji } from '../telegram/ui.js';

const CAT = '7cb1787c32ad10ffc21bbf543c4514984e1f6593f7a0f9b9487af51a824fc37a';

describe('token decimals', () => {
  it('formats raw units as whole tokens', () => {
    expect(fmtTokens(3_127_653n, 2)).toBe('31,276.53');
    expect(fmtTokens(3_127_600n, 2)).toBe('31,276');
    expect(fmtTokens(5n, 2)).toBe('0.05');
    expect(fmtTokens(1_000_000n, 0)).toBe('1,000,000');
  });
  it('parses typed whole tokens into raw units, refusing extra decimals', () => {
    expect(parseTokenAmount('31,276.53', 2)).toBe(3_127_653n);
    expect(parseTokenAmount('1.5', 2)).toBe(150n);
    expect(parseTokenAmount('12', 2)).toBe(1200n);
    expect(parseTokenAmount('1.234', 2)).toBeNull();
    expect(parseTokenAmount('1.5', 0)).toBeNull();
    expect(parseTokenAmount('0', 2)).toBeNull();
    expect(parseTokenAmount('abc', 2)).toBeNull();
  });
  it('converts prices per raw unit to per whole token', () => {
    expect(perWholeToken(0.1574, 2)).toBeCloseTo(15.74);
    expect(perWholeToken(5, 0)).toBe(5);
  });
  it('reads decimals and icon from indexer metadata, validating both', () => {
    expect(metaFromIndexer({ token_id: CAT, bcmr: { token: { decimals: 2 }, uris: { icon: 'https://meta.cashmint.cash/a.webp' } } } as never)).toEqual({ decimals: 2, icon: 'https://meta.cashmint.cash/a.webp' });
    expect(metaFromIndexer(undefined)).toEqual({ decimals: 0, icon: null });
    expect(metaFromIndexer({ bcmr: { token: { decimals: 99 }, uris: { icon: 'ipfs://x' } } } as never)).toEqual({ decimals: 0, icon: null });
    expect(metaFromIndexer({ bcmr: { token: { decimals: '2' }, uris: { icon: 'https://a.b/"><script>' } } } as never)).toEqual({ decimals: 0, icon: null });
  });
});

describe('icons', () => {
  it('only allows plain public https hosts', () => {
    expect(safeIconUrl('https://meta.cashmint.cash/a.webp')).not.toBeNull();
    for (const bad of ['http://a.com/x.png', 'https://localhost/x.png', 'https://signer.railway.internal/x', 'https://10.0.0.1/x.png', 'https://[::1]/x.png', 'https://user:pw@a.com/x.png', 'file:///etc/passwd', 'https://intranet/x.png']) {
      expect(safeIconUrl(bad), bad).toBeNull();
    }
  });

  it('token emoji: the custom emoji when we have one, a plain coin otherwise; ids are digits only', () => {
    const map = { chipnet: { [CAT]: '5368324170671202286', ['b2'.repeat(32)]: '12"><script>' } };
    expect(tokenEmoji(CAT, map)).toBe('<tg-emoji emoji-id="5368324170671202286">🪙</tg-emoji>');
    expect(tokenEmoji('c3'.repeat(32), map)).toBe('🪙');
    expect(tokenEmoji('b2'.repeat(32), map)).toBe('🪙'); // a malformed id is never written into the HTML
  });
});
