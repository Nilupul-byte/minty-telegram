// Token price chart for the 📊 button: an SVG line chart turned into a PNG.
// No text in the image (servers often have no fonts): the caption carries
// the numbers. Display only: nothing here feeds a trade.
import type { PricePoint } from '../vault/market.js';

export const CHART_W = 800;
export const CHART_H = 400;

export interface ChartStats { first: number; last: number; high: number; low: number; changePct: number }

export function chartStats(points: PricePoint[]): ChartStats | null {
  if (points.length < 2) return null;
  const ps = points.map(x => x.p);
  const first = ps[0], last = ps[ps.length - 1];
  return { first, last, high: Math.max(...ps), low: Math.min(...ps), changePct: (last / first - 1) * 100 };
}

/** The chart as SVG: green when the range ended up, red when down. */
export function chartSvg(points: PricePoint[]): string {
  const st = chartStats(points);
  if (!st) throw new Error('a chart needs at least 2 points');
  const pad = { l: 24, r: 24, t: 28, b: 28 };
  const w = CHART_W - pad.l - pad.r, h = CHART_H - pad.t - pad.b;
  const t0 = points[0].t, t1 = points[points.length - 1].t;
  // A flat line sits in the middle instead of dividing by zero.
  const span = st.high - st.low || st.high * 0.02 || 1;
  const lo = st.high === st.low ? st.low - span / 2 : st.low;
  const x = (t: number) => pad.l + (t1 === t0 ? w : ((t - t0) / (t1 - t0)) * w);
  const y = (p: number) => pad.t + h - ((p - lo) / span) * h;
  const xy = points.map(pt => `${x(pt.t).toFixed(1)},${y(pt.p).toFixed(1)}`);
  const up = st.last >= st.first;
  const color = up ? '#22c55e' : '#ef4444';
  const base = (pad.t + h).toFixed(1);
  const grid = [0, 1, 2, 3].map(i => {
    const gy = (pad.t + (h * i) / 3).toFixed(1);
    return `<line x1="${pad.l}" y1="${gy}" x2="${CHART_W - pad.r}" y2="${gy}" stroke="#ffffff" stroke-opacity="0.07" stroke-width="1"/>`;
  }).join('');
  const startY = y(st.first).toFixed(1);
  const [lx, ly] = xy[xy.length - 1].split(',');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${CHART_W}" height="${CHART_H}" viewBox="0 0 ${CHART_W} ${CHART_H}">`
    + `<defs><linearGradient id="fill" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${color}" stop-opacity="0.35"/><stop offset="1" stop-color="${color}" stop-opacity="0"/></linearGradient></defs>`
    + `<rect width="${CHART_W}" height="${CHART_H}" fill="#11161d"/>`
    + grid
    + `<line x1="${pad.l}" y1="${startY}" x2="${CHART_W - pad.r}" y2="${startY}" stroke="#ffffff" stroke-opacity="0.25" stroke-width="1" stroke-dasharray="4 6"/>`
    + `<polygon points="${pad.l},${base} ${xy.join(' ')} ${(CHART_W - pad.r)},${base}" fill="url(#fill)"/>`
    + `<polyline points="${xy.join(' ')}" fill="none" stroke="${color}" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/>`
    + `<circle cx="${lx}" cy="${ly}" r="6" fill="${color}"/><circle cx="${lx}" cy="${ly}" r="12" fill="${color}" fill-opacity="0.25"/>`
    + `</svg>`;
}

/** PNG bytes for Telegram. resvg is loaded on first use (bot only, never the signer). */
export async function chartPng(points: PricePoint[]): Promise<Uint8Array> {
  const { Resvg } = await import('@resvg/resvg-js');
  return new Resvg(chartSvg(points), { font: { loadSystemFonts: false } }).render().asPng();
}
