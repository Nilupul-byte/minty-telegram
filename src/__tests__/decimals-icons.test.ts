// Token decimals (display only; raw units stay internal) and token icons.
import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fmtTokens, parseTokenAmount, perWholeToken } from '../telegram/trade-parse.js';
import { metaFromIndexer } from '../vault/market.js';
import { IconStore, safeIconUrl } from '../telegram/icons.js';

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

  const img = (type: string, bytes = 100, extra: Record<string, string> = {}) =>
    vi.fn(async () => new Response(new Uint8Array(bytes), { status: 200, headers: { 'content-type': type, ...extra } }));

  it('stores a reviewed token icon once and serves our copy', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'icons-'));
    const f = img('image/webp');
    const store = new IconStore(dir, 'https://bot.example.com/', f as never);
    expect(store.urlFor(CAT, 'https://meta.cashmint.cash/a.webp')).toBe('https://meta.cashmint.cash/a.webp'); // not stored yet: its own
    await store.ensure(CAT, 'https://meta.cashmint.cash/a.webp');
    await store.ensure(CAT, 'https://meta.cashmint.cash/a.webp');
    expect(f).toHaveBeenCalledTimes(1);
    expect(store.urlFor(CAT, null)).toBe(`https://bot.example.com/icons/${CAT}.webp`);
    expect(store.serve(`${CAT}.webp`)).toMatchObject({ type: 'image/webp' });
    expect(store.serve('../../etc/passwd')).toBeNull();
    expect(store.serve(`${'ab'.repeat(32)}.webp`)).toBeNull(); // not one we stored
    // Survives a restart (files on the volume).
    expect(new IconStore(dir, 'https://bot.example.com').urlFor(CAT, null)).toContain('/icons/');
  });

  it('refuses SVG, oversized and unsafe icons (falls back to none)', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'icons-'));
    for (const [f, url] of [
      [img('image/svg+xml'), 'https://a.com/x.svg'],
      [img('image/png', 600 * 1024), 'https://a.com/big.png'],
      [img('text/html'), 'https://a.com/x.png'],
      [img('image/png'), 'http://a.com/x.png'],
    ] as const) {
      const store = new IconStore(dir, 'https://bot.example.com', f as never);
      await store.ensure(CAT, url);
      expect(store.serve(`${CAT}.svg`)).toBeNull();
      expect(store.urlFor(CAT, null)).toBeNull();
    }
    // A stray file that isn't a raster image is never picked up from disk.
    writeFileSync(path.join(dir, `${CAT}.svg`), '<svg onload="alert(1)"/>');
    expect(new IconStore(dir, 'https://bot.example.com').urlFor(CAT, null)).toBeNull();
  });
});
