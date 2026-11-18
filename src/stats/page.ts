// Public stats page (GET /stats) and its JSON (GET /stats.json).
// Activity only (PnL is private, in the bot). Self-contained: no external
// scripts, fonts or images. Works without JS (shows "All"); JS adds the
// period toggle, chart tabs, tooltips, relative times and a soft live refresh.
import type { publicStats } from './compute.js';

type Pub = ReturnType<typeof publicStats>;
type PeriodKey = '24h' | '7d' | '30d' | 'all';

const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

export function fmtBch(sats: string | bigint, unit: string): string {
  const n = Number(BigInt(sats)) / 1e8;
  const abs = Math.abs(n);
  const s = abs >= 100 ? abs.toFixed(2) : abs >= 1 ? abs.toFixed(4) : abs.toFixed(6);
  return `${n < 0 ? '−' : ''}${s} ${unit}`;
}
/** Big figures: the unit is set smaller so the number stays on one line. */
const big = (s: string) => s.replace(/ (t?BCH)$/, '<span class="u">$1</span>');
const n = (x: number) => x.toLocaleString('en-US');
const plural = (x: number, one: string, many = one + 's') => `${n(x)} ${x === 1 ? one : many}`;
const shortDay = (d: string) => new Date(d + 'T00:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

/** Stable avatar colour + initials for a token. */
function avatar(name: string, seed: string, size = 32): string {
  let h = 0;
  for (const c of seed.slice(0, 12)) h = (h * 31 + c.charCodeAt(0)) % 360;
  const initials = name.replace(/[^A-Za-z0-9]/g, '').slice(0, 2).toUpperCase() || '?';
  return `<span class="av" style="--h:${h};width:${size}px;height:${size}px;font-size:${Math.round(size * 0.38)}px" aria-hidden="true">${esc(initials)}</span>`;
}

const ICON = {
  volume: '<path d="M4 19V9M10 19V5M16 19v-7M22 19H2"/>',
  wallets: '<path d="M3 7h15a3 3 0 0 1 3 3v7a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3V7Zm0 0 2.5-3H16v3"/><circle cx="16.5" cy="13.5" r="1.2"/>',
  trades: '<path d="M7 7h12l-3-3M17 17H5l3 3"/>',
  sparkle: '<path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5 18 18M6 18l2.5-2.5M15.5 8.5 18 6"/>',
  up: '<path d="M7 17 17 7M9 7h8v8"/>',
  down: '<path d="M7 7l10 10M17 9v8H9"/>',
};
const icon = (k: keyof typeof ICON) => `<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[k]}</svg>`;

/** Tiny bar sparkline for a KPI card. */
function spark(vals: number[]): string {
  const max = Math.max(...vals, 0);
  if (max <= 0) return '<div class="spark empty"></div>';
  return `<div class="spark">${vals.map(v => `<i style="height:${Math.max(8, Math.round((v / max) * 100))}%"${v > 0 ? '' : ' class="z"'}></i>`).join('')}</div>`;
}

/** Daily bars in HTML (crisp at any width, real hover tooltips). `b` stacks on top of `a`. */
function barChart(id: string, days: string[], a: number[], b: number[] | null, fmt: (v: number) => string, hidden: boolean): string {
  const totals = a.map((x, i) => x + (b ? b[i] : 0));
  const max = Math.max(...totals, 0);
  const niceMax = max <= 0 ? 1 : (() => { const p = 10 ** Math.floor(Math.log10(max)); const m = max / p; return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * p; })();
  const pct = (v: number) => `${((v / niceMax) * 100).toFixed(2)}%`;
  const cols = days.map((d, i) => {
    const today = i === days.length - 1;
    const tip = `<b>${esc(today ? 'Today' : shortDay(d))}</b>${b ? `<span><i class="sw a"></i>Buys ${esc(fmt(a[i]))}</span><span><i class="sw b"></i>Sells ${esc(fmt(b[i]))}</span>` : `<span>${esc(fmt(a[i]))}</span>`}`;
    return `<div class="col${today ? ' today' : ''}${totals[i] === 0 ? ' zero' : ''}" tabindex="0"><div class="stack" style="height:${totals[i] > 0 ? pct(totals[i]) : '3px'}">${b && b[i] > 0 ? `<div class="seg-b" style="height:${((b[i] / totals[i]) * 100).toFixed(2)}%"></div>` : ''}${a[i] > 0 ? `<div class="seg-a" style="height:${((a[i] / totals[i]) * 100).toFixed(2)}%"></div>` : ''}</div><div class="tip">${tip}</div></div>`;
  }).join('');
  // Axis shows bare numbers (the unit is in the chart title and the tooltips).
  const ticks = [1, 0.5, 0].map(f => `<span style="bottom:${f * 100}%">${f === 0 ? '0' : esc(fmt(niceMax * f).split(' ')[0])}</span>`).join('');
  return `<div id="${id}" class="chartbox${hidden ? ' hidden' : ''}">
  <div class="plot"><div class="bars" style="--n:${days.length}">${cols}</div><div class="yax">${ticks}</div></div>
  <div class="xax"><span>${esc(shortDay(days[0]))}</span><span>${esc(shortDay(days[Math.floor(days.length / 2)]))}</span><span>Today</span></div></div>`;
}

export function renderStatsPage(p: Pub | null, opts: { network: 'chipnet' | 'mainnet'; botUsername?: string; blockHeight?: number | null; explorerTx?: string }): string {
  const unit = opts.network === 'chipnet' ? 'tBCH' : 'BCH';
  const explorer = opts.explorerTx ?? (opts.network === 'chipnet' ? 'https://chipnet.chaingraph.cash/tx/' : 'https://explorer.bitcoinunlimited.info/tx/');
  const tg = opts.botUsername ? `https://t.me/${opts.botUsername}` : null;
  const all = p?.periods?.all;
  const since = p?.since ? new Date(p.since).toLocaleDateString('en-US', { month: 'long', day: 'numeric', timeZone: 'UTC' }) : null;
  const daily = p?.daily ?? [];
  const days = daily.map(d => d.day);
  const toBch = (x: string) => Number(BigInt(x)) / 1e8;
  const fmtNum = (v: number) => (v === 0 ? '0' : v >= 100 ? v.toFixed(0) : v >= 1 ? v.toFixed(2) : v >= 0.01 ? v.toFixed(3) : v.toFixed(5));
  const last14 = (xs: number[]) => xs.slice(-14);

  const kpi = (k: string, ic: keyof typeof ICON, label: string, value: string, sub: string, sparkVals: number[] | null) => `
    <div class="kpi">
      <div class="kpi-top"><span class="chip">${icon(ic)}</span><span class="label">${label}</span><span class="delta" data-d="${k}"></span></div>
      <div class="value" data-k="${k}">${value}</div>
      <div class="sub" data-k="${k}Sub">${sub}</div>
      ${sparkVals ? spark(last14(sparkVals)) : '<div class="spark empty"></div>'}
    </div>`;
  const kpis = !p || !all ? '' : `
  <section class="kpis" aria-label="Headline numbers">
    ${kpi('volume', 'volume', 'Volume', big(fmtBch(all.volumeSats, unit)), `${fmtBch(all.avgTradeSats, unit)} avg trade`, daily.map(d => toBch(d.buySats) + toBch(d.sellSats)))}
    ${kpi('trades', 'trades', 'Trades', n(all.trades), `${plural(all.buys, 'buy')} · ${plural(all.sells, 'sell')}`, daily.map(d => d.trades))}
    ${kpi('wallets', 'wallets', 'Wallets trading', n(all.wallets), `${n(all.returningWallets)} came back another day`, null)}
    ${kpi('newWallets', 'sparkle', 'New Smart Wallets', n(all.newWallets), 'non-custodial, on-chain limits', daily.map(d => d.newWallets))}
  </section>`;

  const tabs: Array<[string, string, string]> = [
    ['volume', 'Volume', fmtBch(daily.reduce((t, d) => t + BigInt(d.buySats) + BigInt(d.sellSats), 0n), unit)],
    ['trades', 'Trades', n(daily.reduce((t, d) => t + d.trades, 0))],
    ['wallets', 'New wallets', n(daily.reduce((t, d) => t + d.newWallets, 0))],
  ];
  const hasFees = daily.length > 0 && 'feesSats' in daily[0];
  if (hasFees) tabs.push(['fees', 'Fees', fmtBch(daily.reduce((t, d) => t + BigInt((d as { feesSats?: string }).feesSats ?? '0'), 0n), unit)]);
  const chart = !daily.length ? '' : `
  <section class="card chart-card">
    <div class="chart-head">
      <div><div class="eyebrow" id="chart-label">Volume · last ${daily.length} days</div><div class="big" id="chart-total">${big(tabs[0][2])}</div></div>
      <div class="segctl" role="tablist" aria-label="Chart metric">${tabs.map(([k, l, total], i) => `<button role="tab" data-chart="${k}" data-total="${esc(total)}" data-label="${l}" aria-selected="${i === 0}">${l}</button>`).join('')}</div>
    </div>
    <div class="legend" id="legend-volume"><span><i class="sw a"></i>Buys</span><span><i class="sw b"></i>Sells</span></div>
    ${barChart('chart-volume', days, daily.map(d => toBch(d.buySats)), daily.map(d => toBch(d.sellSats)), v => `${fmtNum(v)} ${unit}`, false)}
    ${barChart('chart-trades', days, daily.map(d => d.trades), null, v => plural(Math.round(v), 'trade'), true)}
    ${barChart('chart-wallets', days, daily.map(d => d.newWallets), null, v => plural(Math.round(v), 'wallet'), true)}
    ${hasFees ? barChart('chart-fees', days, daily.map(d => toBch((d as { feesSats?: string }).feesSats ?? '0')), null, v => `${fmtNum(v)} ${unit}`, true) : ''}
  </section>`;

  const revenue = p && 'revenue' in p && p.revenue ? `
  <section class="card"><div class="eyebrow">Revenue · Minty's 1% fee, all time</div><div class="big">${big(fmtBch(p.revenue.feesSats, unit))}</div></section>` : '';

  const topMax = p?.topTokens.length ? Number(BigInt(p.topTokens[0].volumeSats)) : 0;
  const tokens = !p ? '' : `
  <section class="card">
    <div class="card-head"><h2>Top tokens</h2><span class="hint">by volume · all time</span></div>
    ${p.topTokens.length === 0 ? '<p class="emptyline">No trades yet.</p>' : `<div class="table-wrap"><table>
      <thead><tr><th class="rk">#</th><th>Token</th><th class="num">Volume</th><th class="num hide-s">Trades</th><th class="num hide-s">Traders</th></tr></thead>
      <tbody>${p.topTokens.map((t, i) => `<tr>
        <td class="rk"><span class="rank${i < 3 ? ' top' : ''}">${i + 1}</span></td>
        <td><div class="tokcell">${avatar(t.name, t.category)}<div><div class="tok">${esc(t.name)}</div><div class="cat">${esc(t.category.slice(0, 6))}…${esc(t.category.slice(-4))}</div></div></div></td>
        <td class="num"><div class="volcell"><span class="volbar" style="width:${topMax ? Math.max(6, Math.round((Number(BigInt(t.volumeSats)) / topMax) * 100)) : 0}%"></span><b>${big(fmtBch(t.volumeSats, unit))}</b></div></td>
        <td class="num hide-s">${n(t.trades)} <span class="dim">${t.buys}/${t.sells}</span></td>
        <td class="num hide-s">${n(t.traders)}</td></tr>`).join('')}</tbody>
    </table></div>`}
  </section>`;

  const venues = p?.venues ?? [];
  const vTotal = venues.reduce((t, v) => t + BigInt(v.volumeSats), 0n);
  const share = (x: string) => (vTotal > 0n ? Number((BigInt(x) * 1000n) / vTotal) / 10 : 0);
  const venueCard = !p ? '' : `
  <section class="card">
    <div class="card-head"><h2>Where trades fill</h2><span class="hint">routed to the best price</span></div>
    ${venues.length === 0 ? '<p class="emptyline">No trades yet.</p>' : `
    <div class="sharebar">${venues.map((v, i) => `<span style="flex:${Math.max(share(v.volumeSats), 0.5)}" class="c${i % 6}"></span>`).join('')}</div>
    <ul class="venues">${venues.map((v, i) => `<li>
      <span class="vdot c${i % 6}"></span>
      <div class="vmain"><div class="vrow"><span class="vname">${esc(v.venue)}</span><b>${Math.round(share(v.volumeSats))}%</b></div>
      <div class="vrow dim"><span>${fmtBch(v.volumeSats, unit)}</span><span>${plural(v.trades, 'fill')}</span></div>
      <div class="vtrack"><span class="c${i % 6}" style="width:${share(v.volumeSats)}%"></span></div></div></li>`).join('')}</ul>`}
  </section>`;

  const feedItem = (r: NonNullable<Pub['recent']>[number]) => `<li>
    <span class="dir ${r.side}">${icon(r.side === 'buy' ? 'up' : 'down')}</span>
    ${avatar(r.token, r.token, 28)}
    <div class="fmain"><div><b>${r.side === 'buy' ? 'Bought' : 'Sold'} $${esc(r.token)}</b></div><div class="dim mono">${esc(r.wallet)}</div></div>
    <div class="fright"><div class="amt">${fmtBch(r.sats, unit)}</div><a class="ago" href="${explorer}${esc(r.txid)}" data-at="${esc(r.at)}" target="_blank" rel="noopener">${esc(r.at.slice(11, 16))} UTC</a></div></li>`;
  const feed = !p ? '' : `
  <section class="card feed-card">
    <div class="card-head"><h2><span class="pulse"></span>Live trades</h2><span class="hint">latest first</span></div>
    <ul class="feed" id="feed">${(p.recent ?? []).map(feedItem).join('') || '<li class="emptyline">No trades yet.</li>'}</ul>
  </section>`;

  const data = p ? JSON.stringify({ periods: p.periods, unit, days: daily.length, explorer }).replace(/</g, '\\u003c') : 'null';
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Minty Stats</title>
<meta name="description" content="Minty, by the numbers: every trade through Minty's non-custodial Smart Wallets, live from the chain.">
<style>
:root { color-scheme:light;
  --bg:#f5f7f6; --card:#ffffff; --card2:#f2f5f3; --text:#0d1712; --muted:#5d6b64; --dim:#87948d; --line:#e2e8e4; --line2:#d3dbd6;
  --accent:#12a36d; --accent-2:#5fd3a5; --glow:rgb(18 163 109 / .13); --sell:#6f7ff2; --up:#118a5c; --down:#cf3b30; --tipbg:#0d1712; --tipfg:#f5f7f6;
  --c0:#12a36d; --c1:#6f7ff2; --c2:#e99b2f; --c3:#df6aa2; --c4:#2eaccb; --c5:#9aa39e; --shadow:0 1px 2px rgb(16 24 20 / .04), 0 10px 28px -16px rgb(16 24 20 / .16); }
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { color-scheme:dark;
  --bg:#0a0e0c; --card:#111816; --card2:#17211d; --text:#ecf3ee; --muted:#9aaba2; --dim:#6f7e76; --line:#1f2a26; --line2:#2a3833;
  --accent:#3ddc97; --accent-2:#9cf0cb; --glow:rgb(61 220 151 / .15); --sell:#8b98ff; --up:#3ddc97; --down:#ff6b5e; --tipbg:#ecf3ee; --tipfg:#0a0e0c;
  --c0:#3ddc97; --c1:#8b98ff; --c2:#f5b452; --c3:#f07fb5; --c4:#5cc8e3; --c5:#7d8a83; --shadow:0 1px 0 rgb(255 255 255 / .03) inset, 0 14px 34px -18px rgb(0 0 0 / .8); } }
:root[data-theme="dark"] { color-scheme:dark;
  --bg:#0a0e0c; --card:#111816; --card2:#17211d; --text:#ecf3ee; --muted:#9aaba2; --dim:#6f7e76; --line:#1f2a26; --line2:#2a3833;
  --accent:#3ddc97; --accent-2:#9cf0cb; --glow:rgb(61 220 151 / .15); --sell:#8b98ff; --up:#3ddc97; --down:#ff6b5e; --tipbg:#ecf3ee; --tipfg:#0a0e0c;
  --c0:#3ddc97; --c1:#8b98ff; --c2:#f5b452; --c3:#f07fb5; --c4:#5cc8e3; --c5:#7d8a83; --shadow:0 1px 0 rgb(255 255 255 / .03) inset, 0 14px 34px -18px rgb(0 0 0 / .8); }
* { box-sizing:border-box; }
html { -webkit-text-size-adjust:100%; }
body { margin:0; background:var(--bg); color:var(--text); font:15px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Inter,sans-serif; -webkit-font-smoothing:antialiased; padding-bottom:52px; overflow-x:hidden; }
body::before { content:""; position:absolute; left:0; right:0; top:0; height:620px; background:radial-gradient(48% 70% at 22% 0%, var(--glow), transparent 72%), radial-gradient(36% 60% at 85% 0%, rgb(111 127 242 / .09), transparent 70%); pointer-events:none; z-index:0; }
a { color:inherit; }
.wrap { position:relative; z-index:1; max-width:1160px; margin:0 auto; padding:0 24px; }
@media (max-width:560px) { .wrap { padding:0 16px; } }
.ic { width:18px; height:18px; flex:none; }
.num, .value, .big, .amt, td { font-variant-numeric:tabular-nums; }

.top { position:sticky; top:0; z-index:10; backdrop-filter:saturate(150%) blur(14px); -webkit-backdrop-filter:saturate(150%) blur(14px); background:color-mix(in srgb, var(--bg) 76%, transparent); border-bottom:1px solid color-mix(in srgb, var(--line) 70%, transparent); }
.top .wrap { display:flex; align-items:center; justify-content:space-between; gap:12px; height:62px; }
.brand { display:flex; align-items:center; gap:10px; text-decoration:none; font-weight:750; letter-spacing:-.015em; font-size:17px; }
.logo { width:28px; height:28px; border-radius:9px; background:conic-gradient(from 210deg, var(--accent), var(--c4), var(--sell), var(--accent)); box-shadow:0 0 0 1px rgb(255 255 255 / .1) inset, 0 6px 18px -6px var(--accent); }
.brand small { font-weight:650; color:var(--muted); font-size:12px; padding:2px 9px; border:1px solid var(--line); border-radius:999px; background:color-mix(in srgb, var(--card) 60%, transparent); }
.cta { display:inline-flex; align-items:center; gap:8px; background:var(--accent); color:#03140c; text-decoration:none; font-weight:700; font-size:14px; padding:9px 15px; border-radius:12px; box-shadow:0 10px 22px -12px var(--accent), 0 0 0 1px rgb(255 255 255 / .15) inset; transition:transform .15s ease, filter .15s ease; white-space:nowrap; }
.cta:hover { filter:brightness(1.06); transform:translateY(-1px); }
.cta svg { width:16px; height:16px; }

.hero { display:flex; justify-content:space-between; align-items:flex-end; gap:20px; flex-wrap:wrap; padding:48px 0 28px; }
.pills { display:flex; gap:8px; margin-bottom:16px; flex-wrap:wrap; }
.pill { display:inline-flex; align-items:center; gap:7px; font-size:12.5px; font-weight:650; color:var(--muted); background:color-mix(in srgb, var(--card) 72%, transparent); border:1px solid var(--line); border-radius:999px; padding:4px 11px; }
.pill.live { color:var(--up); }
.pulse { display:inline-block; width:8px; height:8px; border-radius:50%; background:var(--up); animation:pulse 2s infinite; flex:none; }
@keyframes pulse { 0% { box-shadow:0 0 0 0 color-mix(in srgb, var(--up) 55%, transparent); } 70% { box-shadow:0 0 0 8px transparent; } 100% { box-shadow:0 0 0 0 transparent; } }
h1 { font-size:clamp(34px,5.6vw,56px); line-height:1; letter-spacing:-.04em; margin:0; font-weight:780; }
h1 em { font-style:normal; background:linear-gradient(92deg, var(--accent) 10%, var(--c4) 90%); -webkit-background-clip:text; background-clip:text; color:transparent; }
.lede { color:var(--muted); margin:14px 0 0; font-size:16.5px; max-width:520px; }
.segctl { display:inline-flex; background:var(--card2); border:1px solid var(--line); border-radius:12px; padding:3px; gap:2px; flex-wrap:wrap; }
.segctl button { border:0; background:transparent; color:var(--muted); font:inherit; font-size:13px; font-weight:650; padding:6px 12px; border-radius:9px; cursor:pointer; transition:color .15s, background .15s; }
.segctl button:hover { color:var(--text); }
.segctl button[aria-selected="true"] { background:var(--card); color:var(--text); box-shadow:0 1px 3px rgb(0 0 0 / .14), 0 0 0 1px var(--line) inset; }
.segctl button:focus-visible, .col:focus-visible, a:focus-visible { outline:2px solid var(--accent); outline-offset:2px; }

.card { background:var(--card); border:1px solid var(--line); border-radius:20px; padding:22px; box-shadow:var(--shadow); min-width:0; }
.stackv { display:grid; gap:16px; margin-top:16px; }
.card-head { display:flex; align-items:baseline; justify-content:space-between; gap:10px; margin-bottom:16px; }
h2 { font-size:16px; margin:0; letter-spacing:-.01em; display:flex; align-items:center; gap:9px; font-weight:700; }
.hint { font-size:12.5px; color:var(--dim); }
.eyebrow { font-size:12.5px; color:var(--muted); font-weight:650; }
.big { font-size:clamp(28px,3.4vw,36px); font-weight:780; letter-spacing:-.03em; line-height:1.15; margin-top:2px; white-space:nowrap; }
.u { font-size:.48em; font-weight:650; color:var(--muted); margin-left:5px; letter-spacing:0; }
.dim { color:var(--dim); } .mono { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:12px; }
.emptyline { color:var(--dim); margin:4px 0; }

.kpis { display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); gap:14px; }
@media (max-width:960px) { .kpis { grid-template-columns:repeat(2,minmax(0,1fr)); } }
@media (max-width:560px) {
  .kpis { gap:10px; } .kpis .kpi { padding:14px 13px 12px; }
  .kpis .label { white-space:normal; line-height:1.25; } .kpis .sub { white-space:normal; }
  .kpis .value { font-size:21px; white-space:normal; overflow:visible; } .kpis .value .u { display:block; margin:2px 0 0; font-size:12px; }
  .bars { right:34px !important; } .xax { padding-right:34px !important; } }
.kpi { position:relative; background:var(--card); border:1px solid var(--line); border-radius:18px; padding:16px 16px 14px; box-shadow:var(--shadow); overflow:hidden; min-width:0; }
.kpi::before { content:""; position:absolute; inset:0 0 auto; height:1px; background:linear-gradient(90deg, transparent, color-mix(in srgb, var(--accent) 45%, transparent), transparent); }
.kpi-top { display:flex; align-items:center; gap:9px; }
.chip { display:grid; place-items:center; width:30px; height:30px; border-radius:10px; color:var(--accent); background:color-mix(in srgb, var(--accent) 13%, transparent); flex:none; }
.chip .ic { width:16px; height:16px; }
.label { font-size:13px; color:var(--muted); font-weight:650; flex:1; min-width:0; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.delta:empty { display:none; }
.delta { font-size:11.5px; font-weight:750; padding:2px 7px; border-radius:999px; white-space:nowrap; }
.delta.up { color:var(--up); background:color-mix(in srgb, var(--up) 14%, transparent); } .delta.down { color:var(--down); background:color-mix(in srgb, var(--down) 14%, transparent); } .delta.flat { color:var(--muted); background:var(--card2); }
.value { font-size:clamp(23px,2.5vw,30px); font-weight:780; letter-spacing:-.03em; margin-top:14px; line-height:1.1; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.sub { font-size:12.5px; color:var(--muted); margin-top:3px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.spark { display:flex; align-items:flex-end; gap:2px; height:28px; margin-top:14px; }
.spark i { flex:1; border-radius:2px 2px 1px 1px; background:linear-gradient(180deg, var(--accent), color-mix(in srgb, var(--accent) 30%, transparent)); }
.spark i.z { background:var(--line2); opacity:.7; } .spark.empty { height:28px; margin-top:14px; background:linear-gradient(var(--line2), var(--line2)) bottom / 100% 1px no-repeat; opacity:.6; }

.chart-card { margin-top:16px; }
.chart-head { display:flex; justify-content:space-between; align-items:flex-start; gap:14px; flex-wrap:wrap; }
.legend { display:flex; justify-content:flex-end; gap:14px; font-size:12.5px; color:var(--muted); margin:12px 0 10px; } .legend.hidden { visibility:hidden; }
.sw { display:inline-block; width:10px; height:10px; border-radius:3px; margin-right:6px; vertical-align:-1px; } .sw.a { background:var(--accent); } .sw.b { background:var(--sell); }
.chartbox.hidden { display:none; }
.plot { position:relative; height:250px; }
.bars { position:absolute; inset:0 60px 0 0; display:grid; grid-template-columns:repeat(var(--n), minmax(0,1fr)); align-items:end; gap:clamp(3px,1vw,12px);
  background:linear-gradient(to bottom, var(--line) 1px, transparent 1px) 0 0 / 100% 50%; border-bottom:1px solid var(--line2); }
@media (max-width:560px) { .bars { right:48px; } .xax { padding-right:48px !important; } }
.col { position:relative; height:100%; display:flex; align-items:flex-end; justify-content:center; outline:none; }
.stack { width:min(100%, 46px); display:flex; flex-direction:column; border-radius:9px 9px 3px 3px; overflow:hidden; transform-origin:bottom; animation:grow .7s cubic-bezier(.2,.8,.2,1) both; transition:filter .15s; }
.col.zero .stack { background:var(--line2); border-radius:3px; opacity:.55; animation:none; }
.seg-a, .seg-b { flex:none; } .seg-a { background:linear-gradient(180deg, var(--accent-2), var(--accent)); } .seg-b { background:linear-gradient(180deg, color-mix(in srgb, var(--sell) 65%, white), var(--sell)); }
.col:hover .stack, .col:focus .stack { filter:brightness(1.12) saturate(1.1); }
.col.today:not(.zero) .stack { box-shadow:0 12px 28px -10px var(--accent); }
@keyframes grow { from { transform:scaleY(0); } to { transform:scaleY(1); } }
.tip { position:absolute; bottom:calc(100% + 10px); left:50%; transform:translate(-50%, 4px); min-width:128px; padding:9px 12px; border-radius:12px; background:var(--tipbg); color:var(--tipfg); font-size:12px; line-height:1.5; pointer-events:none; opacity:0; transition:opacity .12s, transform .12s; z-index:3; white-space:nowrap; box-shadow:0 14px 30px -12px rgb(0 0 0 / .5); }
.tip b { display:block; font-size:12.5px; margin-bottom:2px; } .tip span { display:block; } .tip .sw { width:8px; height:8px; }
.col.zero .tip { bottom:14px; }
.col:hover .tip, .col:focus .tip { opacity:1; transform:translate(-50%, 0); }
.col:nth-child(-n+3) .tip { left:0; transform:translate(0, 4px); } .col:nth-child(-n+3):hover .tip, .col:nth-child(-n+3):focus .tip { transform:none; }
.col:nth-last-child(-n+3) .tip { left:auto; right:0; transform:translate(0, 4px); } .col:nth-last-child(-n+3):hover .tip, .col:nth-last-child(-n+3):focus .tip { transform:none; }
.yax span { position:absolute; right:0; transform:translateY(50%); font-size:11.5px; color:var(--dim); }
.xax { display:flex; justify-content:space-between; padding-right:60px; margin-top:10px; font-size:12px; color:var(--dim); }

.grid2 { display:grid; grid-template-columns:minmax(0,1.35fr) minmax(0,1fr); gap:16px; }
@media (max-width:900px) { .grid2 { grid-template-columns:minmax(0,1fr); } }

.table-wrap { overflow-x:auto; margin:0 -22px -22px; }
table { width:100%; border-collapse:collapse; }
th, td { padding:12px 22px; text-align:left; white-space:nowrap; }
th { font-size:12px; color:var(--dim); font-weight:650; border-bottom:1px solid var(--line); }
tbody tr + tr { border-top:1px solid var(--line); }
tbody tr { transition:background .12s; } tbody tr:hover { background:color-mix(in srgb, var(--card2) 75%, transparent); }
.num { text-align:right; } .rk { width:44px; padding-right:0; }
.rank { display:inline-grid; place-items:center; width:24px; height:24px; border-radius:8px; background:var(--card2); font-size:12px; font-weight:750; color:var(--muted); }
.rank.top { color:var(--accent); background:color-mix(in srgb, var(--accent) 14%, transparent); }
.tokcell { display:flex; align-items:center; gap:11px; } .tok { font-weight:700; } .cat { font-family:ui-monospace,monospace; font-size:11.5px; color:var(--dim); }
.av { display:inline-grid; place-items:center; flex:none; border-radius:50%; font-weight:800; color:#fff; letter-spacing:-.02em;
  background:linear-gradient(135deg, hsl(var(--h) 68% 56%), hsl(calc(var(--h) + 40) 72% 42%)); box-shadow:0 0 0 2px var(--card), 0 0 0 3px color-mix(in srgb, hsl(var(--h) 70% 55%) 28%, transparent); }
.volcell { position:relative; display:inline-flex; justify-content:flex-end; min-width:160px; }
.volbar { position:absolute; right:0; top:50%; transform:translateY(-50%); height:28px; border-radius:8px; background:linear-gradient(90deg, transparent, color-mix(in srgb, var(--accent) 16%, transparent)); }
.volcell b { position:relative; padding:4px 8px; font-weight:700; } .volcell .u { font-size:.78em; }
@media (max-width:560px) { .hide-s { display:none; } .volcell { min-width:0; } th, td { padding:12px 14px; } .table-wrap { margin:0 -16px -18px; } .card { padding:18px 16px; border-radius:18px; } }

.sharebar { display:flex; height:10px; border-radius:999px; overflow:hidden; gap:3px; margin-bottom:20px; }
.c0 { background:var(--c0); } .c1 { background:var(--c1); } .c2 { background:var(--c2); } .c3 { background:var(--c3); } .c4 { background:var(--c4); } .c5 { background:var(--c5); }
.venues { list-style:none; margin:0; padding:0; display:grid; gap:16px; }
.venues li { display:grid; grid-template-columns:auto 1fr; gap:12px; align-items:start; }
.vdot { width:10px; height:10px; border-radius:50%; margin-top:6px; }
.vrow { display:flex; justify-content:space-between; gap:10px; font-size:14px; } .vrow.dim { font-size:12.5px; margin-top:1px; } .vrow b { font-weight:750; }
.vname { font-weight:650; }
.vtrack { height:5px; border-radius:999px; background:var(--card2); margin-top:9px; overflow:hidden; } .vtrack span { display:block; height:100%; border-radius:999px; }

.feed { list-style:none; margin:0 -10px; padding:0; }
.feed li { display:grid; grid-template-columns:auto auto minmax(0,1fr) auto; align-items:center; gap:12px; padding:10px; border-radius:12px; transition:background .12s; }
.feed li + li { box-shadow:0 -1px 0 var(--line); }
.feed li:hover { background:color-mix(in srgb, var(--card2) 75%, transparent); }
.feed li.new { animation:slidein .6s ease both; }
@keyframes slidein { from { opacity:0; transform:translateY(-8px); background:color-mix(in srgb, var(--accent) 14%, transparent); } }
.dir { display:grid; place-items:center; width:32px; height:32px; border-radius:10px; } .dir .ic { width:15px; height:15px; }
.dir.buy { color:var(--up); background:color-mix(in srgb, var(--up) 13%, transparent); } .dir.sell { color:var(--down); background:color-mix(in srgb, var(--down) 13%, transparent); }
.fmain { min-width:0; } .fmain b { font-weight:650; } .fmain .mono { overflow:hidden; text-overflow:ellipsis; }
.fright { text-align:right; } .amt { font-weight:700; white-space:nowrap; } .ago { font-size:12px; color:var(--dim); text-decoration:none; } .ago:hover { color:var(--accent); }
@media (max-width:560px) { .feed .av { display:none; } .feed li { grid-template-columns:auto minmax(0,1fr) auto; } }

.foot { display:flex; justify-content:space-between; gap:12px; flex-wrap:wrap; color:var(--dim); font-size:12.5px; padding:26px 0 10px; }
.foot a { color:var(--muted); text-decoration:none; } .foot a:hover { color:var(--accent); }
.ticker { position:fixed; bottom:0; left:0; right:0; z-index:10; background:color-mix(in srgb, var(--card) 86%, transparent); backdrop-filter:blur(12px); -webkit-backdrop-filter:blur(12px); border-top:1px solid var(--line); font-size:12.5px; color:var(--muted); }
.ticker .wrap { display:flex; gap:24px; height:42px; align-items:center; overflow-x:auto; white-space:nowrap; scrollbar-width:none; }
.ticker .wrap::-webkit-scrollbar { display:none; }
.ticker b { color:var(--text); font-weight:650; }
.ticker .live { color:var(--up); font-weight:750; display:inline-flex; align-items:center; gap:7px; }
.emptystate { padding:64px 22px; text-align:center; color:var(--muted); }
@media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation:none !important; transition:none !important; } }
</style></head>
<body>
<header class="top"><div class="wrap">
  <a class="brand" href="/stats"><span class="logo"></span>Minty <small>Stats</small></a>
  ${tg ? `<a class="cta" href="${tg}" target="_blank" rel="noopener"><svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M21.9 4.3 18.7 19.5c-.2 1.1-.9 1.3-1.8.8l-4.9-3.6-2.4 2.3c-.3.3-.5.5-1 .5l.4-5 9-8.2c.4-.3-.1-.5-.6-.2L6.3 13.2l-4.8-1.5c-1-.3-1.1-1 .2-1.5L20.5 3c.9-.3 1.7.2 1.4 1.3Z"/></svg>Trade on Telegram</a>` : ''}
</div></header>
<main class="wrap">
  <section class="hero">
    <div>
      <div class="pills"><span class="pill live"><span class="pulse"></span>Live</span>${opts.network === 'chipnet' ? '<span class="pill">Chipnet · test coins</span>' : '<span class="pill">Bitcoin Cash</span>'}${since ? `<span class="pill">Since ${esc(since)}</span>` : ''}</div>
      <h1>Minty, <em>by the numbers</em></h1>
      <p class="lede">Every trade through Minty's non-custodial Smart Wallets, live from the chain.</p>
    </div>
    ${p?.periods ? `<div class="segctl" role="tablist" aria-label="Period">${(['24h', '7d', '30d', 'all'] as PeriodKey[]).map(k => `<button role="tab" data-period="${k}" aria-selected="${k === 'all'}">${k === 'all' ? 'All time' : k.toUpperCase()}</button>`).join('')}</div>` : ''}
  </section>
  ${!p ? '<div class="card emptystate">Stats are taking a breather. Try again in a minute.</div>' : `${kpis}${chart}<div class="stackv">${revenue}<div class="grid2">${tokens}${venueCard}</div>${feed}</div>`}
  <footer class="foot"><span>Recorded on-chain by Minty's signer as each trade lands.</span><a href="/stats.json">Raw data ↗</a></footer>
</main>
<div class="ticker"><div class="wrap"><span class="live"><span class="pulse"></span>Live</span>${p ? `<span>24h volume <b id="t-vol">${fmtBch(p.periods?.['24h']?.volumeSats ?? p.volume24hSats, unit)}</b></span><span>Trades <b id="t-trades">${n(p.trades)}</b></span>` : ''}${opts.blockHeight ? `<span>${opts.network === 'chipnet' ? 'Chipnet' : 'BCH'} block <b>${n(opts.blockHeight)}</b></span>` : ''}<span>Updated <b id="t-upd" data-at="${p ? esc(p.generatedAt) : ''}">${p ? esc(p.generatedAt.slice(11, 16)) + ' UTC' : '-'}</b></span></div></div>
<script>
(() => {
  const D = ${data};
  if (!D) return;
  const $ = (s, r = document) => r.querySelector(s), $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const fmt = (s, u) => { const v = Number(BigInt(s)) / 1e8, a = Math.abs(v); return (v < 0 ? '−' : '') + (a >= 100 ? a.toFixed(2) : a >= 1 ? a.toFixed(4) : a.toFixed(6)) + ' ' + u; };
  const big = s => s.replace(/ (t?BCH)$/, '<span class="u">$1</span>');
  const nf = x => Number(x).toLocaleString('en-US');
  const pl = (x, one) => nf(x) + ' ' + (x === 1 ? one : one + 's');
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const delta = (k, pct, show) => { const el = $('[data-d="' + k + '"]'); if (!el) return; if (!show || pct == null) { el.textContent = ''; el.className = 'delta'; return; } el.className = 'delta ' + (pct > 0 ? 'up' : pct < 0 ? 'down' : 'flat'); el.textContent = (pct > 0 ? '+' : '') + pct + '%'; };
  const set = (k, h) => { const el = $('[data-k="' + k + '"]'); if (el) el.innerHTML = h; };
  let period = 'all';
  function render() {
    const p = D.periods && D.periods[period]; if (!p) return; const u = D.unit, show = period !== 'all';
    set('volume', big(fmt(p.volumeSats, u))); set('volumeSub', fmt(p.avgTradeSats, u) + ' avg trade'); delta('volume', p.volumeChangePct, show);
    set('trades', nf(p.trades)); set('tradesSub', pl(p.buys, 'buy') + ' · ' + pl(p.sells, 'sell')); delta('trades', p.tradesChangePct, show);
    set('wallets', nf(p.wallets)); set('walletsSub', nf(p.returningWallets) + ' came back another day');
    set('newWallets', nf(p.newWallets));
    $$('[data-period]').forEach(b => b.setAttribute('aria-selected', String(b.dataset.period === period)));
  }
  $$('[data-period]').forEach(b => b.addEventListener('click', () => { period = b.dataset.period; render(); try { localStorage.setItem('minty-stats-period', period); } catch (e) {} }));
  $$('[data-chart]').forEach(b => b.addEventListener('click', () => {
    $$('[data-chart]').forEach(x => x.setAttribute('aria-selected', String(x === b)));
    $$('.chartbox').forEach(s => s.classList.toggle('hidden', s.id !== 'chart-' + b.dataset.chart));
    const lg = $('#legend-volume'); if (lg) lg.classList.toggle('hidden', b.dataset.chart !== 'volume');
    $('#chart-total').innerHTML = big(b.dataset.total);
    $('#chart-label').textContent = b.dataset.label + ' · last ' + D.days + ' days';
  }));
  const rel = t => { const s = (Date.now() - Date.parse(t)) / 1000; return s < 45 ? 'just now' : s < 3600 ? Math.round(s / 60) + 'm ago' : s < 86400 ? Math.floor(s / 3600) + 'h ago' : Math.floor(s / 86400) + 'd ago'; };
  const times = () => { $$('#feed [data-at]').forEach(a => { a.textContent = rel(a.dataset.at); }); const u = $('#t-upd'); if (u && u.dataset.at) u.textContent = rel(u.dataset.at); };
  try { const k = localStorage.getItem('minty-stats-period'); if (k && D.periods[k]) period = k; } catch (e) {}
  render(); times(); setInterval(times, 20000);
  // Soft live refresh: numbers, ticker and feed update in place; new trades slide in.
  const UP = ${JSON.stringify(icon('up'))}, DOWN = ${JSON.stringify(icon('down'))};
  async function refresh() {
    if (document.hidden) return;
    try {
      const r = await fetch('/stats.json', { cache: 'no-store' }); if (!r.ok) return; const j = await r.json();
      if (j.periods) { D.periods = j.periods; render(); }
      const tv = $('#t-vol'); if (tv && j.periods) tv.textContent = fmt(j.periods['24h'].volumeSats, D.unit);
      const tt = $('#t-trades'); if (tt) tt.textContent = nf(j.trades);
      const tu = $('#t-upd'); if (tu) tu.dataset.at = j.generatedAt;
      const feed = $('#feed');
      if (feed && j.recent && j.recent.length) {
        const old = new Set($$('.ago', feed).map(a => a.getAttribute('href')));
        feed.innerHTML = j.recent.map(x => {
          const href = D.explorer + x.txid;
          return '<li' + (old.has(href) ? '' : ' class="new"') + '><span class="dir ' + x.side + '">' + (x.side === 'buy' ? UP : DOWN) + '</span><span class="av" style="--h:' + ([...x.token].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 0)) + ';width:28px;height:28px;font-size:11px" aria-hidden="true">' + esc(x.token.replace(/[^A-Za-z0-9]/g, '').slice(0, 2).toUpperCase() || '?') + '</span><div class="fmain"><div><b>' + (x.side === 'buy' ? 'Bought' : 'Sold') + ' $' + esc(x.token) + '</b></div><div class="dim mono">' + esc(x.wallet) + '</div></div><div class="fright"><div class="amt">' + fmt(x.sats, D.unit) + '</div><a class="ago" href="' + esc(href) + '" data-at="' + esc(x.at) + '" target="_blank" rel="noopener"></a></div></li>';
        }).join('');
        times();
      }
    } catch (e) {}
  }
  setInterval(refresh, 60000);
})();
</script>
</body></html>`;
}
