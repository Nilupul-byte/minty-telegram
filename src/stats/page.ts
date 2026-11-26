// Public stats page (GET /stats) and its JSON (GET /stats.json).
// Activity only (PnL is private, in the bot). No external scripts or fonts; the
// only images are Minty's logo and token icons served by the bot itself
// (src/stats/assets.ts). Works without JS (shows "All"); JS adds the period
// toggle, chart tabs, tooltips, relative times and a soft live refresh.
//
// Look: Minty's own art. Navy backdrop with a dot grid, mint (her hair) and cyan
// (her eyes), thin glowing "piping" lines like her jacket, a Telegram-style
// message from her as the hero, and numbers set like a trading tape.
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
const isCat = (c: string) => /^[0-9a-f]{64}$/.test(c);

/** A token's icon if we have one, else its initials on a navy coin. */
function tokIcon(name: string, category: string | undefined, icons: ReadonlySet<string>, size: number): string {
  if (category && isCat(category) && icons.has(category)) {
    return `<img class="ti" src="/stats/t/${category}.webp" width="${size}" height="${size}" alt="" loading="lazy" decoding="async">`;
  }
  const initials = name.replace(/[^A-Za-z0-9]/g, '').slice(0, 2).toUpperCase() || '?';
  return `<span class="ti ini" style="width:${size}px;height:${size}px;font-size:${Math.round(size * 0.36)}px" aria-hidden="true">${esc(initials)}</span>`;
}

const ICON = {
  up: '<path d="M7 17 17 7M9 7h8v8"/>',
  down: '<path d="M7 7l10 10M17 9v8H9"/>',
};
const icon = (k: keyof typeof ICON) => `<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[k]}</svg>`;

/** Tiny bar sparkline for a readout cell. */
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

export function renderStatsPage(p: Pub | null, opts: {
  network: 'chipnet' | 'mainnet'; botUsername?: string; blockHeight?: number | null; explorerTx?: string;
  /** Token categories with an icon at /stats/t/<category>.webp. */
  icons?: ReadonlySet<string>;
  /** Minty's logo is served at /stats/minty.webp. */
  logo?: boolean;
}): string {
  const unit = opts.network === 'chipnet' ? 'tBCH' : 'BCH';
  const icons = opts.icons ?? new Set<string>();
  const explorer = opts.explorerTx ?? (opts.network === 'chipnet' ? 'https://chipnet.chaingraph.cash/tx/' : 'https://bchexplorer.cash/tx/');
  const tg = opts.botUsername ? `https://t.me/${opts.botUsername}` : null;
  const all = p?.periods?.all;
  const since = p?.since ? new Date(p.since).toLocaleDateString('en-US', { month: 'long', day: 'numeric', timeZone: 'UTC' }) : null;
  const daily = p?.daily ?? [];
  const days = daily.map(d => d.day);
  const toBch = (x: string) => Number(BigInt(x)) / 1e8;
  const fmtNum = (v: number) => (v === 0 ? '0' : v >= 100 ? v.toFixed(0) : v >= 1 ? v.toFixed(2) : v >= 0.01 ? v.toFixed(3) : v.toFixed(5));
  const last14 = (xs: number[]) => xs.slice(-14);
  const logo = (cls: string, size: number) => opts.logo
    ? `<img class="${cls}" src="/stats/minty.webp" width="${size}" height="${size}" alt="Minty">`
    : `<span class="${cls} nologo" style="width:${size}px;height:${size}px" aria-hidden="true">M</span>`;

  // Minty's message in the hero: what happened lately, in her voice.
  const d24 = p?.periods?.['24h'];
  const top = p?.topTokens[0];
  const say = !p ? 'My numbers are taking a breather. Check back in a minute.'
    : d24 && d24.trades > 0
      ? `Last 24h you made <b>${plural(d24.trades, 'trade')}</b> worth <b>${esc(fmtBch(d24.volumeSats, unit))}</b> through my Smart Wallets.${top ? ` Most traded so far: <b>$${esc(top.name)}</b>.` : ''}`
      : p.trades > 0
        ? `Quiet day on the desk. So far: <b>${plural(p.trades, 'trade')}</b>, <b>${esc(fmtBch(p.volumeSats, unit))}</b> in volume.`
        : 'No trades yet. Open a Smart Wallet and be the first.';

  const cell = (k: string, label: string, value: string, sub: string, sparkVals: number[] | null) => `
    <div class="cell">
      <div class="cell-top"><span class="label">${label}</span><span class="delta" data-d="${k}"></span></div>
      <div class="value" data-k="${k}">${value}</div>
      <div class="sub" data-k="${k}Sub">${sub}</div>
      ${sparkVals ? spark(last14(sparkVals)) : '<div class="spark empty"></div>'}
    </div>`;
  const readout = !p || !all ? '' : `
  <section class="readout piped" aria-label="Headline numbers">
    ${cell('volume', 'Volume', big(fmtBch(all.volumeSats, unit)), `${fmtBch(all.avgTradeSats, unit)} avg trade`, daily.map(d => toBch(d.buySats) + toBch(d.sellSats)))}
    ${cell('trades', 'Trades', n(all.trades), `${plural(all.buys, 'buy')} · ${plural(all.sells, 'sell')}`, daily.map(d => d.trades))}
    ${cell('wallets', 'Traders', n(all.wallets), `${n(all.returningWallets)} came back another day`, null)}
    ${cell('newWallets', 'New Smart Wallets', n(all.newWallets), 'non-custodial, on-chain limits', daily.map(d => d.newWallets))}
  </section>`;

  const tabs: Array<[string, string, string]> = [
    ['volume', 'Volume', fmtBch(daily.reduce((t, d) => t + BigInt(d.buySats) + BigInt(d.sellSats), 0n), unit)],
    ['trades', 'Trades', n(daily.reduce((t, d) => t + d.trades, 0))],
    ['wallets', 'New wallets', n(daily.reduce((t, d) => t + d.newWallets, 0))],
  ];
  const hasFees = daily.length > 0 && 'feesSats' in daily[0];
  if (hasFees) tabs.push(['fees', 'Fees', fmtBch(daily.reduce((t, d) => t + BigInt((d as { feesSats?: string }).feesSats ?? '0'), 0n), unit)]);
  const chart = !daily.length ? '' : `
  <section class="card piped chart-card">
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
    ${p.topTokens.length === 0 ? '<p class="emptyline">No trades yet.</p>' : `<ol class="toks">${p.topTokens.map((t, i) => `<li>
      <span class="rk">${String(i + 1).padStart(2, '0')}</span>
      ${tokIcon(t.name, t.category, icons, 36)}
      <div class="tmain"><div class="trow"><span class="tok">$${esc(t.name)}</span><b class="tvol">${big(fmtBch(t.volumeSats, unit))}</b></div>
        <div class="trow dim"><span>${plural(t.trades, 'trade')} · ${plural(t.traders, 'trader')}</span><span class="bs"><span class="up">${t.buys}B</span> <span class="down">${t.sells}S</span></span></div>
        <div class="vtrack"><span style="width:${topMax ? Math.max(4, Math.round((Number(BigInt(t.volumeSats)) / topMax) * 100)) : 0}%"></span></div></div></li>`).join('')}</ol>`}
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
      <div class="vrow dim"><span>${fmtBch(v.volumeSats, unit)}</span><span>${plural(v.trades, 'fill')}</span></div></div></li>`).join('')}</ul>`}
  </section>`;

  // One line of the tape. The JS below builds the same markup on refresh (keep them in step).
  const tapeRow = (r: NonNullable<Pub['recent']>[number]) => `<li><a class="row ${r.side}" href="${explorer}${esc(r.txid)}" target="_blank" rel="noopener">
    <span class="t" data-at="${esc(r.at)}">${esc(r.at.slice(11, 16))}</span>
    <span class="side">${r.side === 'buy' ? 'BUY' : 'SELL'}</span>
    <span class="tk">${tokIcon(r.token, 'category' in r ? r.category : undefined, icons, 26)}<b>$${esc(r.token)}</b></span>
    <span class="w">${esc(r.wallet)}</span>
    <span class="amt">${big(fmtBch(r.sats, unit))}</span></a></li>`;
  const tape = !p ? '' : `
  <section class="card piped tape-card">
    <div class="card-head"><h2><span class="pulse"></span>Live tape</h2><span class="hint">latest first · tap a row for the transaction</span></div>
    <ol class="tape" id="tape">${(p.recent ?? []).map(tapeRow).join('') || '<li class="emptyline">No trades yet.</li>'}</ol>
  </section>`;

  const data = p ? JSON.stringify({ periods: p.periods, unit, days: daily.length, explorer, icons: [...icons] }).replace(/</g, '\\u003c') : 'null';
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Minty's ledger · live trading stats</title>
<meta name="description" content="Every trade through Minty's non-custodial Smart Wallets on Bitcoin Cash, live from the chain.">
<meta name="theme-color" content="#060a12">
${opts.logo ? '<link rel="icon" href="/stats/minty.webp" type="image/webp">' : ''}
<style>
:root { color-scheme:dark;
  --bg:#060a12; --card:#0b111d; --card2:#101828; --text:#e6f2ee; --muted:#93a3b8; --dim:#5e6e85; --line:#16213a; --line2:#213052;
  --mint:#7fe9c3; --mint-2:#c4f8e4; --cyan:#4fdfe9; --sell:#ff8a73; --up:#7fe9c3; --down:#ff8a73; --tipbg:#e6f2ee; --tipfg:#060a12;
  --dot:rgb(127 233 195 / .085); --glow:rgb(127 233 195 / .16);
  --c0:#7fe9c3; --c1:#4fdfe9; --c2:#ff8a73; --c3:#f5c26b; --c4:#b9a4ff; --c5:#5e6e85;
  --mono:ui-monospace,"SF Mono","JetBrains Mono","Cascadia Mono",Menlo,Consolas,monospace; }
@media (prefers-color-scheme: light) { :root:not([data-theme="dark"]) { color-scheme:light;
  --bg:#f2f6f4; --card:#ffffff; --card2:#eef3f1; --text:#0a1420; --muted:#4f5f72; --dim:#7d8b9b; --line:#dfe7e4; --line2:#cbd7d3;
  --mint:#0f9d70; --mint-2:#3fcf9b; --cyan:#0a98a8; --sell:#e0553d; --up:#0f8a62; --down:#d2462f; --tipbg:#0a1420; --tipfg:#f2f6f4;
  --dot:rgb(10 20 32 / .07); --glow:rgb(15 157 112 / .12);
  --c0:#0f9d70; --c1:#0a98a8; --c2:#e0553d; --c3:#d99a1c; --c4:#7b61e0; --c5:#9aa6b2; } }
* { box-sizing:border-box; }
html { -webkit-text-size-adjust:100%; }
body { margin:0; background:var(--bg); color:var(--text); font:15px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif; -webkit-font-smoothing:antialiased; padding-bottom:48px; overflow-x:hidden; }
/* Minty's backdrop: a faint dot grid with a mint glow behind her, fading out down the page. */
body::before { content:""; position:absolute; inset:0 0 auto; height:720px; pointer-events:none; z-index:0;
  background:radial-gradient(40% 55% at 14% 8%, var(--glow), transparent 70%), radial-gradient(var(--dot) 1px, transparent 1.3px) 0 0 / 20px 20px;
  -webkit-mask-image:linear-gradient(#000 30%, transparent); mask-image:linear-gradient(#000 30%, transparent); }
a { color:inherit; }
.wrap { position:relative; z-index:1; max-width:1120px; margin:0 auto; padding:0 24px; }
@media (max-width:560px) { .wrap { padding:0 14px; } }
.ic { width:16px; height:16px; flex:none; }
.value, .big, .amt, .num, .t, .w, .rk, .tvol, .vrow b, .yax, .xax, .ticker b, .delta, .bs { font-family:var(--mono); font-variant-numeric:tabular-nums; }

.top { position:sticky; top:0; z-index:10; backdrop-filter:blur(14px) saturate(140%); -webkit-backdrop-filter:blur(14px) saturate(140%); background:color-mix(in srgb, var(--bg) 78%, transparent); border-bottom:1px solid var(--line); }
.top .wrap { display:flex; align-items:center; justify-content:space-between; gap:12px; height:60px; }
.brand { display:flex; align-items:center; gap:10px; text-decoration:none; font-weight:700; font-size:17px; letter-spacing:-.01em; }
.brand .mark { width:32px; height:32px; border-radius:50%; box-shadow:0 0 0 1.5px var(--mint), 0 0 14px -2px var(--mint); }
.brand small { font:600 11px/1 var(--mono); color:var(--mint); letter-spacing:.08em; text-transform:uppercase; padding:4px 7px; border:1px solid color-mix(in srgb, var(--mint) 40%, transparent); border-radius:6px; }
.nologo { display:inline-grid; place-items:center; background:var(--card2); color:var(--mint); font-weight:800; border-radius:50%; }
.cta { display:inline-flex; align-items:center; gap:8px; background:var(--mint); color:#04140e; text-decoration:none; font-weight:700; font-size:14px; padding:9px 15px; border-radius:999px; box-shadow:0 8px 24px -10px var(--mint); transition:transform .15s ease, filter .15s ease; white-space:nowrap; }
.cta:hover { filter:brightness(1.07); transform:translateY(-1px); }
.cta svg { width:16px; height:16px; }

/* Hero: Minty, and a message from her. */
.hero { display:grid; grid-template-columns:auto minmax(0,1fr) auto; gap:26px; align-items:end; padding:46px 0 30px; }
.portrait { position:relative; width:132px; height:132px; }
.portrait .face { width:132px; height:132px; border-radius:50%; display:block; box-shadow:0 0 0 2px var(--bg), 0 0 0 3.5px var(--mint), 0 0 46px -6px var(--mint); }
.portrait .on { position:absolute; right:9px; bottom:9px; width:16px; height:16px; border-radius:50%; background:var(--up); box-shadow:0 0 0 3px var(--bg); animation:pulse 2.4s infinite; }
.kicker { font:600 11.5px/1 var(--mono); letter-spacing:.14em; text-transform:uppercase; color:var(--mint); display:flex; gap:10px; align-items:center; flex-wrap:wrap; }
.kicker .sep { width:18px; height:1px; background:color-mix(in srgb, var(--mint) 50%, transparent); }
.kicker .net { color:var(--muted); }
h1 { font-size:clamp(34px,5.2vw,54px); line-height:1; letter-spacing:-.035em; margin:12px 0 16px; font-weight:750; }
h1 em { font-style:normal; color:var(--mint); text-shadow:0 0 28px color-mix(in srgb, var(--mint) 45%, transparent); }
.bubble { position:relative; display:inline-block; max-width:560px; background:var(--card2); border:1px solid var(--line2); border-radius:18px 18px 18px 5px; padding:11px 15px 9px; font-size:15.5px; color:var(--text); }
.bubble b { color:var(--mint-2); font-weight:650; }
.bubble .meta { display:block; text-align:right; font:11px/1.2 var(--mono); color:var(--dim); margin-top:4px; }
@media (prefers-color-scheme: light) { :root:not([data-theme="dark"]) .bubble b { color:var(--mint); } }
.segctl { display:inline-flex; border:1px solid var(--line2); border-radius:999px; padding:3px; gap:2px; flex-wrap:wrap; background:color-mix(in srgb, var(--card) 70%, transparent); }
.segctl button { border:0; background:transparent; color:var(--muted); font:600 12.5px/1 var(--mono); padding:8px 12px; border-radius:999px; cursor:pointer; transition:color .15s, background .15s; }
.segctl button:hover { color:var(--text); }
.segctl button[aria-selected="true"] { background:var(--mint); color:#04140e; }
.segctl button:focus-visible, .col:focus-visible, a:focus-visible { outline:2px solid var(--cyan); outline-offset:2px; }
@media (max-width:760px) {
  .hero { grid-template-columns:auto minmax(0,1fr); gap:16px 18px; padding:30px 0 22px; }
  .portrait, .portrait .face { width:84px; height:84px; } .portrait .on { right:4px; bottom:4px; width:13px; height:13px; }
  .hero > .segctl { grid-column:1 / -1; justify-self:start; } .bubble { font-size:14.5px; } }
@media (max-width:460px) { .hero { grid-template-columns:minmax(0,1fr); } .portrait { display:none; } }

/* Piping: a thin mint seam along the top-left of a panel, like the lines on her jacket. */
.piped { position:relative; }
.piped::before { content:""; position:absolute; inset:-1px auto auto -1px; width:min(62%, 420px); height:70%; border-top:1.5px solid var(--mint); border-left:1.5px solid var(--mint); border-top-left-radius:inherit; pointer-events:none;
  filter:drop-shadow(0 0 4px color-mix(in srgb, var(--mint) 70%, transparent));
  -webkit-mask-image:radial-gradient(120% 120% at 0 0, #000 18%, transparent 62%); mask-image:radial-gradient(120% 120% at 0 0, #000 18%, transparent 62%); opacity:.75; }

.card { background:var(--card); border:1px solid var(--line); border-radius:18px; padding:22px; min-width:0; }
.stackv { display:grid; gap:16px; margin-top:16px; }
.card-head { display:flex; align-items:baseline; justify-content:space-between; gap:10px; margin-bottom:14px; flex-wrap:wrap; }
h2 { font-size:15px; margin:0; display:flex; align-items:center; gap:9px; font-weight:700; letter-spacing:-.005em; }
.hint { font-size:12.5px; color:var(--dim); }
.eyebrow { font:600 11.5px/1.2 var(--mono); color:var(--muted); letter-spacing:.06em; text-transform:uppercase; }
.big { font-size:clamp(26px,3.2vw,34px); font-weight:650; letter-spacing:-.03em; line-height:1.15; margin-top:6px; white-space:nowrap; }
.u { font-size:.5em; font-weight:600; color:var(--muted); margin-left:6px; letter-spacing:0; }
.dim { color:var(--dim); }
.emptyline { color:var(--dim); margin:4px 0; list-style:none; }
.pulse { display:inline-block; width:8px; height:8px; border-radius:50%; background:var(--up); animation:pulse 2s infinite; flex:none; }
@keyframes pulse { 0% { box-shadow:0 0 0 0 color-mix(in srgb, var(--up) 55%, transparent); } 70% { box-shadow:0 0 0 8px transparent; } 100% { box-shadow:0 0 0 0 transparent; } }

/* Readout: one panel, four cells split by seams. */
.readout { display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); background:var(--card); border:1px solid var(--line); border-radius:18px; }
.cell { padding:18px 20px 16px; min-width:0; }
.cell + .cell { border-left:1px solid var(--line); }
@media (max-width:900px) { .readout { grid-template-columns:repeat(2,minmax(0,1fr)); } .cell:nth-child(3) { border-left:0; } .cell:nth-child(n+3) { border-top:1px solid var(--line); } }
.cell-top { display:flex; align-items:center; gap:8px; }
.label { font:600 11px/1.3 var(--mono); color:var(--muted); letter-spacing:.08em; text-transform:uppercase; flex:1; min-width:0; }
.delta:empty { display:none; }
.delta { font-size:11px; font-weight:700; padding:2px 6px; border-radius:6px; white-space:nowrap; }
.delta.up { color:var(--up); background:color-mix(in srgb, var(--up) 13%, transparent); } .delta.down { color:var(--down); background:color-mix(in srgb, var(--down) 13%, transparent); } .delta.flat { color:var(--muted); background:var(--card2); }
.value { font-size:clamp(22px,2.4vw,29px); font-weight:650; letter-spacing:-.035em; margin-top:12px; line-height:1.1; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.sub { font-size:12.5px; color:var(--muted); margin-top:4px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.spark { display:flex; align-items:flex-end; gap:2px; height:24px; margin-top:14px; }
.spark i { flex:1; border-radius:2px 2px 0 0; background:linear-gradient(180deg, var(--mint), color-mix(in srgb, var(--mint) 20%, transparent)); }
.spark i.z { background:var(--line2); opacity:.7; } .spark.empty { height:24px; margin-top:14px; background:linear-gradient(var(--line2), var(--line2)) bottom / 100% 1px no-repeat; opacity:.6; }
@media (max-width:560px) { .cell { padding:14px 14px 12px; } .label, .sub { white-space:normal; } .value { font-size:20px; white-space:normal; } .value .u { display:block; margin:3px 0 0; font-size:11px; } }

.chart-card { margin-top:16px; }
.chart-head { display:flex; justify-content:space-between; align-items:flex-start; gap:14px; flex-wrap:wrap; }
.legend { display:flex; justify-content:flex-end; gap:14px; font-size:12.5px; color:var(--muted); margin:12px 0 10px; } .legend.hidden { visibility:hidden; }
.sw { display:inline-block; width:10px; height:10px; border-radius:3px; margin-right:6px; vertical-align:-1px; } .sw.a { background:var(--mint); } .sw.b { background:var(--sell); }
.chartbox.hidden { display:none; }
.plot { position:relative; height:240px; }
.bars { position:absolute; inset:0 60px 0 0; display:grid; grid-template-columns:repeat(var(--n), minmax(0,1fr)); align-items:end; gap:clamp(3px,1vw,10px);
  background:linear-gradient(to bottom, var(--line) 1px, transparent 1px) 0 0 / 100% 50%; border-bottom:1px solid var(--line2); }
@media (max-width:560px) { .bars { right:46px; } .xax { padding-right:46px !important; } }
.col { position:relative; height:100%; display:flex; align-items:flex-end; justify-content:center; outline:none; }
.stack { width:min(100%, 40px); display:flex; flex-direction:column; border-radius:6px 6px 2px 2px; overflow:hidden; transform-origin:bottom; animation:grow .7s cubic-bezier(.2,.8,.2,1) both; transition:filter .15s; }
.col.zero .stack { background:var(--line2); border-radius:2px; opacity:.55; animation:none; }
.seg-a, .seg-b { flex:none; } .seg-a { background:linear-gradient(180deg, var(--mint-2), var(--mint)); } .seg-b { background:linear-gradient(180deg, color-mix(in srgb, var(--sell) 60%, white), var(--sell)); }
.col:hover .stack, .col:focus .stack { filter:brightness(1.12); }
.col.today:not(.zero) .stack { box-shadow:0 0 22px -4px var(--mint); }
@keyframes grow { from { transform:scaleY(0); } to { transform:scaleY(1); } }
.tip { position:absolute; bottom:calc(100% + 10px); left:50%; transform:translate(-50%, 4px); min-width:128px; padding:9px 12px; border-radius:10px; background:var(--tipbg); color:var(--tipfg); font-size:12px; line-height:1.5; pointer-events:none; opacity:0; transition:opacity .12s, transform .12s; z-index:3; white-space:nowrap; box-shadow:0 14px 30px -12px rgb(0 0 0 / .5); }
.tip b { display:block; font-size:12.5px; margin-bottom:2px; } .tip span { display:block; font-family:var(--mono); } .tip .sw { width:8px; height:8px; }
.col.zero .tip { bottom:14px; }
.col:hover .tip, .col:focus .tip { opacity:1; transform:translate(-50%, 0); }
.col:nth-child(-n+3) .tip { left:0; transform:translate(0, 4px); } .col:nth-child(-n+3):hover .tip, .col:nth-child(-n+3):focus .tip { transform:none; }
.col:nth-last-child(-n+3) .tip { left:auto; right:0; transform:translate(0, 4px); } .col:nth-last-child(-n+3):hover .tip, .col:nth-last-child(-n+3):focus .tip { transform:none; }
.yax span { position:absolute; right:0; transform:translateY(50%); font-size:11px; color:var(--dim); }
.xax { display:flex; justify-content:space-between; padding-right:60px; margin-top:10px; font-size:11.5px; color:var(--dim); }

.grid2 { display:grid; grid-template-columns:minmax(0,1.3fr) minmax(0,1fr); gap:16px; }
@media (max-width:900px) { .grid2 { grid-template-columns:minmax(0,1fr); } }

/* Token icons: real ones where the token publishes one. */
.ti { flex:none; border-radius:50%; display:inline-block; object-fit:cover; background:var(--card2); box-shadow:0 0 0 1px var(--line2); }
.ti.ini { display:inline-grid; place-items:center; color:var(--mint); font:700 11px/1 var(--mono); letter-spacing:-.02em; }

.toks { list-style:none; margin:0; padding:0; display:grid; gap:4px; }
.toks li { display:grid; grid-template-columns:26px auto minmax(0,1fr); gap:12px; align-items:center; padding:8px 0; }
.toks li + li { border-top:1px dashed var(--line); }
.rk { font-size:12px; color:var(--dim); } .toks li:nth-child(-n+3) .rk { color:var(--mint); }
.trow { display:flex; justify-content:space-between; gap:10px; align-items:baseline; } .trow.dim { font-size:12px; margin-top:1px; }
.tok { font-weight:700; } .tvol { font-weight:600; font-size:14px; } .tvol .u { font-size:.75em; }
.bs .up { color:var(--up); } .bs .down { color:var(--down); }
.vtrack { height:3px; border-radius:999px; background:var(--card2); margin-top:7px; overflow:hidden; } .vtrack span { display:block; height:100%; border-radius:999px; background:linear-gradient(90deg, var(--cyan), var(--mint)); }

.sharebar { display:flex; height:8px; border-radius:999px; overflow:hidden; gap:3px; margin-bottom:20px; }
.c0 { background:var(--c0); } .c1 { background:var(--c1); } .c2 { background:var(--c2); } .c3 { background:var(--c3); } .c4 { background:var(--c4); } .c5 { background:var(--c5); }
.venues { list-style:none; margin:0; padding:0; display:grid; gap:14px; }
.venues li { display:grid; grid-template-columns:auto 1fr; gap:12px; align-items:start; }
.vdot { width:9px; height:9px; border-radius:2px; margin-top:7px; }
.vrow { display:flex; justify-content:space-between; gap:10px; font-size:14px; } .vrow.dim { font-size:12.5px; margin-top:1px; } .vrow b { font-weight:650; }
.vname { font-weight:650; }

/* The tape: one dense line per trade, like a terminal. */
.tape { list-style:none; margin:0 -12px; padding:0; }
.tape li + li { border-top:1px solid var(--line); }
.row { display:grid; grid-template-columns:62px 52px minmax(0,1fr) auto minmax(118px,auto); gap:14px; align-items:center; padding:9px 12px; text-decoration:none; border-radius:10px; transition:background .12s; }
.row:hover { background:var(--card2); }
.t { font-size:12px; color:var(--dim); }
.side { justify-self:start; font:700 10.5px/1 var(--mono); letter-spacing:.08em; padding:4px 6px; border-radius:5px; }
.buy .side { color:var(--up); background:color-mix(in srgb, var(--up) 12%, transparent); }
.sell .side { color:var(--down); background:color-mix(in srgb, var(--down) 12%, transparent); }
.tk { display:flex; align-items:center; gap:9px; min-width:0; } .tk b { font-weight:650; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.w { font-size:12px; color:var(--dim); }
.amt { text-align:right; font-weight:600; font-size:14px; white-space:nowrap; } .amt .u { font-size:.72em; }
.tape li.new .row { animation:slidein .7s ease both; }
@keyframes slidein { from { opacity:0; transform:translateY(-6px); background:color-mix(in srgb, var(--mint) 14%, transparent); } }
@media (max-width:640px) { .row { grid-template-columns:44px minmax(0,1fr) auto; gap:10px; padding:10px 12px; } .side { display:none; } .w { display:none; }
  .buy .tk b::before { content:"+ "; color:var(--up); } .sell .tk b::before { content:"− "; color:var(--down); } }

.foot { display:flex; justify-content:space-between; gap:12px; flex-wrap:wrap; color:var(--dim); font-size:12.5px; padding:26px 0 10px; }
.foot a { color:var(--muted); text-decoration:none; } .foot a:hover { color:var(--mint); }
.ticker { position:fixed; bottom:0; left:0; right:0; z-index:10; background:color-mix(in srgb, var(--bg) 88%, transparent); backdrop-filter:blur(12px); -webkit-backdrop-filter:blur(12px); border-top:1px solid var(--line); font:12px/1 var(--mono); color:var(--muted); }
.ticker .wrap { display:flex; gap:26px; height:40px; align-items:center; overflow-x:auto; white-space:nowrap; scrollbar-width:none; }
.ticker .wrap::-webkit-scrollbar { display:none; }
.ticker b { color:var(--text); font-weight:600; }
.ticker .live { color:var(--up); font-weight:700; display:inline-flex; align-items:center; gap:7px; letter-spacing:.08em; }
.emptystate { padding:64px 22px; text-align:center; color:var(--muted); }
@media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation:none !important; transition:none !important; } }
</style></head>
<body>
<header class="top"><div class="wrap">
  <a class="brand" href="/stats">${logo('mark', 32)}Minty <small>Ledger</small></a>
  ${tg ? `<a class="cta" href="${tg}" target="_blank" rel="noopener"><svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M21.9 4.3 18.7 19.5c-.2 1.1-.9 1.3-1.8.8l-4.9-3.6-2.4 2.3c-.3.3-.5.5-1 .5l.4-5 9-8.2c.4-.3-.1-.5-.6-.2L6.3 13.2l-4.8-1.5c-1-.3-1.1-1 .2-1.5L20.5 3c.9-.3 1.7.2 1.4 1.3Z"/></svg>Trade with Minty</a>` : ''}
</div></header>
<main class="wrap">
  <section class="hero">
    <div class="portrait">${logo('face', 132)}<span class="on" title="Live"></span></div>
    <div>
      <div class="kicker"><span>Live from the chain</span><span class="sep"></span><span class="net">${opts.network === 'chipnet' ? 'Chipnet · test coins' : 'Bitcoin Cash'}</span>${since ? `<span class="sep"></span><span class="net">since ${esc(since)}</span>` : ''}</div>
      <h1>Minty's <em>ledger</em></h1>
      <p class="bubble">${say}<span class="meta">Minty${p ? ` · ${esc(p.generatedAt.slice(11, 16))} UTC` : ''}</span></p>
    </div>
    ${p?.periods ? `<div class="segctl" role="tablist" aria-label="Period">${(['24h', '7d', '30d', 'all'] as PeriodKey[]).map(k => `<button role="tab" data-period="${k}" aria-selected="${k === 'all'}">${k === 'all' ? 'ALL' : k.toUpperCase()}</button>`).join('')}</div>` : ''}
  </section>
  ${!p ? '<div class="card emptystate">Stats are taking a breather. Try again in a minute.</div>' : `${readout}${chart}<div class="stackv">${revenue}${tape}<div class="grid2">${tokens}${venueCard}</div></div>`}
  <footer class="foot"><span>Recorded by Minty's signer as each trade lands on-chain.</span><a href="/stats.json">Raw data ↗</a></footer>
</main>
<div class="ticker"><div class="wrap"><span class="live"><span class="pulse"></span>LIVE</span>${p ? `<span>24h vol <b id="t-vol">${fmtBch(p.periods?.['24h']?.volumeSats ?? p.volume24hSats, unit)}</b></span><span>Trades <b id="t-trades">${n(p.trades)}</b></span>` : ''}${opts.blockHeight ? `<span>Block <b>${n(opts.blockHeight)}</b></span>` : ''}<span>Updated <b id="t-upd" data-at="${p ? esc(p.generatedAt) : ''}">${p ? esc(p.generatedAt.slice(11, 16)) + ' UTC' : '-'}</b></span></div></div>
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
  const ICONS = new Set(D.icons || []);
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
  const rel = t => { const s = (Date.now() - Date.parse(t)) / 1000; return s < 45 ? 'now' : s < 3600 ? Math.round(s / 60) + 'm ago' : s < 86400 ? Math.floor(s / 3600) + 'h ago' : Math.floor(s / 86400) + 'd ago'; };
  const times = () => { $$('#tape [data-at]').forEach(a => { a.textContent = rel(a.dataset.at); }); const u = $('#t-upd'); if (u && u.dataset.at) u.textContent = rel(u.dataset.at); };
  try { const k = localStorage.getItem('minty-stats-period'); if (k && D.periods[k]) period = k; } catch (e) {}
  render(); times(); setInterval(times, 20000);
  // Same markup as tapeRow() on the server.
  const tok = (name, cat, size) => (cat && /^[0-9a-f]{64}$/.test(cat) && ICONS.has(cat))
    ? '<img class="ti" src="/stats/t/' + cat + '.webp" width="' + size + '" height="' + size + '" alt="" loading="lazy" decoding="async">'
    : '<span class="ti ini" style="width:' + size + 'px;height:' + size + 'px;font-size:' + Math.round(size * 0.36) + 'px" aria-hidden="true">' + esc(String(name).replace(/[^A-Za-z0-9]/g, '').slice(0, 2).toUpperCase() || '?') + '</span>';
  const row = (x, fresh) => '<li' + (fresh ? ' class="new"' : '') + '><a class="row ' + (x.side === 'buy' ? 'buy' : 'sell') + '" href="' + esc(D.explorer + x.txid) + '" target="_blank" rel="noopener">'
    + '<span class="t" data-at="' + esc(x.at) + '"></span><span class="side">' + (x.side === 'buy' ? 'BUY' : 'SELL') + '</span>'
    + '<span class="tk">' + tok(x.token, x.category, 26) + '<b>$' + esc(x.token) + '</b></span><span class="w">' + esc(x.wallet) + '</span>'
    + '<span class="amt">' + big(fmt(x.sats, D.unit)) + '</span></a></li>';
  // Soft live refresh: numbers, ticker and tape update in place; new trades slide in.
  async function refresh() {
    if (document.hidden) return;
    try {
      const r = await fetch('/stats.json', { cache: 'no-store' }); if (!r.ok) return; const j = await r.json();
      if (j.periods) { D.periods = j.periods; render(); }
      const tv = $('#t-vol'); if (tv && j.periods) tv.textContent = fmt(j.periods['24h'].volumeSats, D.unit);
      const tt = $('#t-trades'); if (tt) tt.textContent = nf(j.trades);
      const tu = $('#t-upd'); if (tu) tu.dataset.at = j.generatedAt;
      const tape = $('#tape');
      if (tape && j.recent && j.recent.length) {
        const old = new Set($$('.row', tape).map(a => a.getAttribute('href')));
        tape.innerHTML = j.recent.map(x => row(x, !old.has(D.explorer + x.txid))).join('');
        times();
      }
    } catch (e) {}
  }
  setInterval(refresh, 60000);
})();
</script>
</body></html>`;
}
