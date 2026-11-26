import { describe, it, expect, vi, afterEach } from 'vitest';
import { chartPng, chartStats, chartSvg } from '../chart.js';
import { Market } from '../../vault/market.js';

describe('chart', () => {
  it('stats: first, last, high, low, change', () => {
    expect(chartStats([{ t: 1, p: 10 }])).toBeNull();
    const st = chartStats([{ t: 1, p: 10 }, { t: 2, p: 15 }, { t: 3, p: 8 }])!;
    expect(st).toMatchObject({ first: 10, last: 8, high: 15, low: 8 });
    expect(st.changePct).toBeCloseTo(-20);
  });

  it('green when up, red when down, a flat line does not divide by zero', async () => {
    expect(chartSvg([{ t: 1, p: 1 }, { t: 2, p: 2 }])).toContain('#22c55e');
    expect(chartSvg([{ t: 1, p: 2 }, { t: 2, p: 1 }])).toContain('#ef4444');
    const flat = chartSvg([{ t: 1, p: 3 }, { t: 2, p: 3 }]);
    expect(flat).not.toMatch(/NaN|Infinity/);
    const png = await chartPng([{ t: 1, p: 1 }, { t: 2, p: 3 }, { t: 3, p: 2 }]);
    expect(png.length).toBeGreaterThan(1000);
  });
});

describe('Market.priceHistory (indexer)', () => {
  afterEach(() => vi.unstubAllGlobals());
  const CAT = 'ab'.repeat(32);
  const market = () => new Market({ network: 'mainnet', provider: {} as never });

  it('sorts, drops junk and carries the last price over steps without trades', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ history: [
      { time: 3600 * 3, avg: 12 }, { time: 0, avg: 10 }, { time: 900, avg: 'x' }, { time: 1800, avg: -1 },
    ] })));
    vi.stubGlobal('fetch', fetchMock);
    const m = market();
    const pts = await m.priceHistory(CAT, '7d');
    expect(pts).toEqual([{ t: 0, p: 10 }, { t: 3600, p: 10 }, { t: 7200, p: 10 }, { t: 10800, p: 12 }]);
    expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toMatch(/\/price\/(ab){32}\/history\?start=\d+&end=\d+&stepsize=3600$/);
    await m.priceHistory(CAT, '7d');
    expect(fetchMock).toHaveBeenCalledTimes(1); // cached
  });

  it('bad ids never reach the URL; indexer down = empty', async () => {
    const fetchMock = vi.fn(async () => { throw new Error('down'); });
    vi.stubGlobal('fetch', fetchMock);
    const m = market();
    expect(await m.priceHistory('../x', '1d')).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await m.priceHistory(CAT, '1d')).toEqual([]);
  });
});
