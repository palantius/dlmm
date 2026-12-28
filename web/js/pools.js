// Pools (/app): every Palantius pair from the lens, with its price, liquidity, fee now and bin step. Before launch it
// lists the pairs anyone can open first instead, marked as not open yet.
// Above the table, the protocol in numbers: pools and liquidity from the lens, volume, fees and swaps over 24 hours from
// /api/stats (the pairs' Swap events), LP wallets from their deposits. The Advanced switch (remembered in this
// browser) adds sortable columns: volume, fees, fee APR, base and variable fee, the liquidity range and the pool's age.
import './shell.js';
import { $, $$, esc, usd, pairImg, getJson, ago } from './util.js';
import { BY_SYM, STOCKS } from './tokens.js';
import { live, dep, pairs, view, sym, nameOf, logoOf, toNum, fmtPrice, pct, presetFee, isNative, request, why } from './chain.js';
import { priceTable, MULTICALL3 } from './pricepaths.js';
import { readContract, encodeCall, decodeResult, fn, priceFromId, getVariableFee, feeToPercent } from './dlmm/index.js';

const box = $('#ptable');
let rows = [], filter = 'all', q = new URLSearchParams(location.search).get('q') || '';
$('#q').value = q;

const lg = (t) => ({ ...t, logo: logoOf(t) || '/brand/sun-96.webp' });
const isUsdg = (t) => t.a.toLowerCase() === BY_SYM.USDG.a.toLowerCase();
function match(r) {
  if (filter === 'stock' && r.x.k !== 'stock') return false;
  if (filter === 'eth' && !isNative(r.x) && !isNative(r.y)) return false;
  if (filter === 'usdg' && !isUsdg(r.x) && !isUsdg(r.y)) return false;
  if (!q) return true;
  const s = q.toLowerCase();
  return [r.x.s, r.x.n, r.x.u, r.y.s, sym(r.x), sym(r.y), r.pair].some((v) => v && String(v).toLowerCase().includes(s));
}

// ---------------------------------------------------------------- before launch: pairs ready to open
function readyPairs() {
  const usdg = BY_SYM.USDG, weth = BY_SYM.WETH;
  const step = (t) => (['SPY', 'QQQ', 'SGOV', 'GLD'].includes(t.u) ? 5 : 10);
  const list = [{ x: weth, y: usdg, binStep: 10 }, ...STOCKS.map((t) => ({ x: t, y: usdg, binStep: step(t) }))];
  return list.filter((r) => r.x && r.y);
}
function renderReady() {
  const list = rows.filter(match);
  box.innerHTML = `<div class="prow th"><span>Pair</span><span class="num">Quote</span><span class="num">Bin step</span><span class="num">Base fee</span><span class="num">Issuer</span><span></span></div>` +
    (list.length ? list.map((r) => `<div class="prow ready"><div class="pr">${pairImg(lg(r.x), lg(r.y), 32)}<div><b>${esc(sym(r.x))} / ${esc(sym(r.y))}</b><small><span class="chip-s">${esc(nameOf(r.x))}</span></small></div></div>
      <span class="num">${esc(sym(r.y))}</span><span class="num">${r.binStep}</span><span class="num">${presetFee(r.binStep).toFixed(2)}%</span><span class="num">${esc(r.x.i || '-')}</span><span class="go"><span class="chip-s hot">Not open yet</span></span></div>`).join('')
      : '<div class="empty"><b>No pair matches</b>Try another token or clear the filter.</div>') +
    `<div class="ptable-foot">${rows.length} pairs ready to open. Any other Robinhood Chain token can be paired too, from Create a pool.</div>`;
}

// ---------------------------------------------------------------- live pools
let usdOf = () => null;
function pricesInUsd(vs, ethUsd) {
  // a quote asset's dollar price from its deepest pool against USDG (USDG itself is $1); ETH from the market when
  // Palantius has no ETH / USDG pool with liquidity yet
  const usdg = BY_SYM.USDG.a.toLowerCase(), best = {};
  for (const v of vs) if (v.y.a.toLowerCase() === usdg && v.reserveX > 0n && v.reserveY > 0n && (!best[v.x.a.toLowerCase()] || v.tvlY > best[v.x.a.toLowerCase()].tvlY)) best[v.x.a.toLowerCase()] = v;
  return (t) => { const a = t.a.toLowerCase(); if (a === usdg) return 1; if (best[a]) return best[a].price; return isNative(t) && ethUsd > 0 ? ethUsd : null; };
}
async function marketEthUsd() {
  try { return (await priceTable(request, await getJson('/data/price-paths.json'))).ethUsd; } catch { return null; }
}
function renderLive() {
  const list = rows.filter(match);
  box.innerHTML = `<div class="prow th"><span>Pool</span><span class="num">Price</span><span class="num">Liquidity</span><span class="num">Fee now</span><span class="num">Bin step</span><span></span></div>` +
    (list.length ? list.map((r) => {
      const u = usdOf(r.y), liq = u != null ? usd(r.tvlY * u) : `${fmtPrice(r.tvlY)} ${esc(sym(r.y))}`;
      return `<a class="prow" href="/pool/${r.pair}"><div class="pr">${pairImg(lg(r.x), lg(r.y), 32)}<div><b>${esc(sym(r.x))} / ${esc(sym(r.y))}</b><small><span class="chip-s">${esc(nameOf(r.x))}</span></small></div></div>
        <span class="num">${fmtPrice(r.price)}<small>${esc(sym(r.y))} per ${esc(sym(r.x))}</small></span><span class="num">${liq}</span><span class="num">${pct(r.fees.totalFee)}<small>base ${pct(r.fees.baseFee)}</small></span><span class="num">${r.binStep}</span><span class="go"><span class="btn btn-ghost btn-sm">Open</span></span></a>`;
    }).join('') : emptyRow());
}
const emptyRow = () => `<div class="empty"><b>${rows.length ? 'No pool matches' : 'No pools yet'}</b>${rows.length ? 'Try another token or clear the filter.' : 'Be the first: open one from Create a pool.'}</div>`;

// ---------------------------------------------------------------- swap stats (/api/stats) and liquidity ranges
let stats = null, statsState = 'loading'; // 'loading' | 'ok' | 'off'
const ranges = new Map(); // pair -> { lo, hi } bin ids with liquidity, or null when the pool is empty
let rangesState = 'idle'; // 'idle' | 'loading' | 'ok' | 'off'

async function loadStats() {
  try {
    const s = await getJson('/api/stats', { timeout: 25000 });
    if (!s || !s.ok || !s.pairs) throw new Error('no stats');
    stats = s; statsState = 'ok';
  } catch { stats = null; statsState = 'off'; }
}
// the lowest and highest bin with liquidity of every pool, in one Multicall3 read (LBPair.getNextNonEmptyBin walks
// the pool's bin tree: up from id 0, down from the top id)
const TOP_ID = 16777215;
async function loadRanges() {
  if (rangesState === 'loading' || rangesState === 'ok') return;
  rangesState = 'loading';
  try {
    const f = fn('LBPair', 'getNextNonEmptyBin');
    const calls = rows.flatMap((r) => [
      { target: r.pair, allowFailure: true, callData: encodeCall(f, [false, 0]) },
      { target: r.pair, allowFailure: true, callData: encodeCall(f, [true, TOP_ID]) },
    ]);
    const res = await readContract(request, { address: (await dep()).multicall3 || MULTICALL3, contract: 'Multicall3', name: 'aggregate3', args: [calls] });
    rows.forEach((r, i) => {
      const a = res[2 * i], b = res[2 * i + 1];
      if (!a.success || !b.success) return;
      const lo = Number(decodeResult(f, a.returnData)), hi = Number(decodeResult(f, b.returnData));
      ranges.set(r.pair, lo === 0 || hi === TOP_ID || hi < lo ? null : { lo, hi });
    });
    rangesState = 'ok';
  } catch { rangesState = 'off'; }
}

// every number a row shows in the advanced view, and what it sorts by (null sorts last either way)
function metrics(r) {
  const u = usdOf(r.y), s = stats?.pairs?.[r.pair.toLowerCase()] || null;
  const inUsd = (y) => (y != null && u != null ? y * u : null);
  const tvl = inUsd(r.tvlY);
  const vol = s ? inUsd(s.volY) : null, fees = s ? inUsd(s.feesY) : null;
  const lpFees = s && s.feesY != null ? inUsd(s.feesY - s.protocolFeesY) : null;
  const day = tvl > 0 && lpFees != null ? (lpFees / tvl) * 100 : null; // LP fees over 24h as a share of TVL
  const rg = ranges.has(r.pair) ? ranges.get(r.pair) : undefined;
  const maxFee = r.fees.baseFee + getVariableFee(r.fees.maxVolatilityAccumulator, Number(r.binStep), r.fees.variableFeeControl);
  return {
    u, s, tvl, vol, fees, lpFees, day, apr: day != null ? day * 365 : null, rg, maxFee,
    swaps: s ? s.swaps : null,
    created: s ? s.createdBlock : null, createdTime: s ? s.createdTime : null,
  };
}
const COLS = [
  { k: 'pool', label: 'Pool', v: (r) => `${sym(r.x)}/${sym(r.y)}`.toLowerCase(), asc: true },
  { k: 'price', label: 'Price', title: 'The active bin price: token Y per token X', v: (r) => r.price },
  { k: 'tvl', label: 'TVL', title: 'Liquidity in every bin, in dollars', v: (r, m) => m.tvl },
  { k: 'vol', label: 'Volume 24h', title: 'Tokens swapped in over the last 24 hours, fees included', v: (r, m) => m.vol },
  { k: 'fees', label: 'Fees 24h', title: 'Fees paid by swaps over the last 24 hours; the LP share below', v: (r, m) => m.fees },
  { k: 'apr', label: 'Fee APR', title: 'LP fees over the last 24 hours divided by TVL, times 365. Below: the same over one day', v: (r, m) => m.apr },
  { k: 'base', label: 'Base fee', title: 'The fixed part of the swap fee; below, the most it can reach with the variable part', v: (r) => feeToPercent(r.fees.baseFee) },
  { k: 'var', label: 'Variable fee', title: 'The part of the fee that rises with volatility, right now; below, the total fee now', v: (r) => feeToPercent(r.fees.variableFee) },
  { k: 'range', label: 'Liquidity range', title: 'Lowest to highest bin holding liquidity, as prices', v: (r, m) => (m.rg ? m.rg.hi - m.rg.lo + 1 : null) },
  { k: 'age', label: 'Created', title: 'When the pool was created, and its block', v: (r, m) => m.created },
];
const ADV_KEY = 'pal.pools.adv', SORT_KEY = 'pal.pools.sort';
const store = { get: (k) => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } } };
let adv = store.get(ADV_KEY) === '1';
let sort = (() => { try { const s = JSON.parse(store.get(SORT_KEY) || ''); if (COLS.some((c) => c.k === s.k) && (s.dir === 1 || s.dir === -1)) return s; } catch { /* default */ } return { k: 'tvl', dir: -1 }; })();

const dash = (v) => (v == null ? '<span class="na">-</span>' : v);
const amt = (raw, d) => { const n = toNum(raw, d); return n === 0 ? '0' : n.toLocaleString('en-US', { maximumSignificantDigits: 4 }); }; // a reserve, short
const money = (v) => (v == null ? null : v > 0 && v < 0.01 ? '<$0.01' : usd(v));
const perc = (v, dp = 2) => (v == null ? null : v > 0 && v < 10 ** -dp ? `<${(10 ** -dp).toFixed(dp)}%` : `${v.toFixed(dp)}%`);
function cell(r, m, k) {
  const X = sym(r.x), Y = sym(r.y);
  const statsDash = statsState === 'loading' ? '<i class="skel s"></i>' : '<span class="na">-</span>';
  switch (k) {
    case 'pool': return `<div class="pr">${pairImg(lg(r.x), lg(r.y), 28)}<div><b>${esc(X)} / ${esc(Y)}</b><small><span class="chip-s">Bin step ${r.binStep}</span></small></div></div>`;
    case 'price': return `<span class="num" title="Active bin ${r.activeId}">${fmtPrice(r.price)}<small>${esc(Y)} per ${esc(X)}</small></span>`;
    case 'tvl': return `<span class="num">${m.tvl != null ? money(m.tvl) : `${fmtPrice(r.tvlY)} ${esc(Y)}`}<small>${amt(r.reserveX, r.tokenX.decimals)} ${esc(X)} + ${amt(r.reserveY, r.tokenY.decimals)} ${esc(Y)}</small></span>`;
    case 'vol': return `<span class="num">${m.s ? dash(money(m.vol)) : statsDash}<small>${m.swaps != null ? `${m.swaps.toLocaleString('en-US')} swap${m.swaps === 1 ? '' : 's'}` : '&nbsp;'}</small></span>`;
    case 'fees': return `<span class="num">${m.s ? dash(money(m.fees)) : statsDash}<small>${m.lpFees != null ? `${money(m.lpFees)} to LPs` : '&nbsp;'}</small></span>`;
    case 'apr': return `<span class="num">${m.s ? dash(perc(m.apr)) : statsDash}<small>${m.day != null ? `${perc(m.day, 3)} in 24h` : m.s && !(m.tvl > 0) ? 'no liquidity' : '&nbsp;'}</small></span>`;
    case 'base': return `<span class="num">${pct(r.fees.baseFee)}<small>max ${pct(m.maxFee)}</small></span>`;
    case 'var': return `<span class="num">${pct(r.fees.variableFee)}<small>total ${pct(r.fees.totalFee)}</small></span>`;
    case 'range': {
      if (m.rg === undefined) return `<span class="num">${rangesState === 'off' ? '<span class="na">-</span>' : '<i class="skel s"></i>'}<small>&nbsp;</small></span>`;
      if (m.rg === null) return '<span class="num"><span class="na">-</span><small>no liquidity</small></span>';
      const p = (id) => fmtPrice(priceFromId(id, Number(r.binStep), r.tokenX.decimals, r.tokenY.decimals));
      const n = m.rg.hi - m.rg.lo + 1;
      return `<span class="num" title="Bins ${m.rg.lo} to ${m.rg.hi}">${p(m.rg.lo)} - ${p(m.rg.hi)}<small>${n} bin${n === 1 ? '' : 's'} wide</small></span>`;
    }
    case 'age': {
      if (m.created == null) return `<span class="num">${m.s ? '<span class="na">-</span>' : statsDash}<small>&nbsp;</small></span>`;
      const when = m.createdTime ? new Date(m.createdTime * 1000).toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : '';
      return `<span class="num" title="${esc(when)}">${m.createdTime ? ago(m.createdTime) : '<span class="na">-</span>'}<small>block ${m.created.toLocaleString('en-US')}</small></span>`;
    }
  }
  return '';
}
function renderAdv() {
  const list = rows.filter(match).map((r) => ({ r, m: metrics(r) }));
  const col = COLS.find((c) => c.k === sort.k) || COLS[2];
  list.sort((a, b) => {
    const va = col.v(a.r, a.m), vb = col.v(b.r, b.m);
    if (va == null && vb == null) return 0;
    if (va == null) return 1;
    if (vb == null) return -1;
    return (typeof va === 'string' ? va.localeCompare(vb) : va - vb) * sort.dir;
  });
  const th = COLS.map((c) => {
    const on = c.k === sort.k, dir = on ? (sort.dir === 1 ? 'ascending' : 'descending') : 'none';
    return `<span class="${c.k === 'pool' ? 'pc' : 'num'}" role="columnheader" aria-sort="${dir}"><button type="button" data-sort="${c.k}"${c.title ? ` title="${esc(c.title)}"` : ''}>${c.label}<i class="ar${on ? (sort.dir === 1 ? ' up' : ' dn') : ''}" aria-hidden="true"></i></button></span>`;
  }).join('');
  const notes = [];
  if (statsState === 'off') notes.push('Swap stats are unavailable right now, so volume, fees, fee APR and age read as dashes. Prices, liquidity and fees now are live.');
  if (rangesState === 'off') notes.push('Liquidity ranges could not be read just now.');
  box.innerHTML = `<div class="ascroll"><div class="atab" role="table" aria-label="Pools, advanced view"><div class="arow th" role="row">${th}</div>` +
    (list.length ? list.map(({ r, m }) => `<a class="arow" role="row" href="/pool/${r.pair}">${COLS.map((c) => cell(r, m, c.k)).join('')}</a>`).join('') : emptyRow()) +
    `</div></div><div class="ptable-foot">${notes.length ? `<span class="warn">${esc(notes.join(' '))}</span> ` : ''}Dollar values: USDG at $1, ETH at ${usdOf(BY_SYM.WETH) ? usd(usdOf(BY_SYM.WETH)) : 'its market price'}. Click a column title to sort; on a phone, swipe the table sideways for more.</div>`;
  box.classList.add('adv');
}

// ---------------------------------------------------------------- the protocol in numbers
function setTile(id, html, sub) {
  const el = $('#' + id);
  if (el) el.innerHTML = html;
  if (sub !== undefined) { const s = $('#' + id + '-s'); if (s) s.innerHTML = sub || '&nbsp;'; }
}
function renderDash() {
  $('#dash').hidden = false;
  const ms = rows.map((r) => ({ r, m: metrics(r) }));
  const withLiq = rows.filter((r) => r.reserveX > 0n || r.reserveY > 0n).length;
  const tvlKnown = ms.filter(({ m }) => m.tvl != null);
  const tvl = tvlKnown.reduce((s, { m }) => s + m.tvl, 0);
  setTile('d-pools', rows.length.toLocaleString('en-US'), `${withLiq} with liquidity`);
  setTile('d-tvl', tvlKnown.length || !rows.length ? (tvl > 0 && tvl < 0.01 ? '&lt;$0.01' : usd(tvl)) : '-', tvlKnown.length < rows.length ? 'some pools not priced' : 'Across every bin');
  const loadingTile = '<i class="skel"></i>';
  if (statsState !== 'ok') {
    const v = statsState === 'loading' ? loadingTile : '-';
    ['d-vol', 'd-fees', 'd-swaps'].forEach((id) => setTile(id, v, ''));
    setTile('d-lps', v);
    const note = $('#dash-note');
    note.classList.toggle('warn', statsState === 'off');
    note.textContent = statsState === 'off'
      ? 'Swap stats are unavailable right now: volume, fees, swaps and LP wallets read as dashes. Pools and liquidity are live.'
      : 'Reading the pools’ swaps from Robinhood Chain...';
    return;
  }
  const sum = (k) => ms.reduce((s, { m }) => s + (m[k] ?? 0), 0);
  const priced = ms.every(({ m }) => !m.s || m.s.volY === 0 || m.u != null);
  const active = ms.filter(({ m }) => m.swaps > 0).length;
  setTile('d-vol', money(sum('vol')) || '$0.00', priced ? 'Tokens in, fees included' : 'some pools not priced');
  setTile('d-fees', money(sum('fees')) || '$0.00', `${money(sum('lpFees')) || '$0.00'} to LPs`);
  setTile('d-swaps', (stats.totals?.swaps ?? 0).toLocaleString('en-US'), active ? `in ${active} pool${active === 1 ? '' : 's'}` : 'none yet');
  setTile('d-lps', stats.totals?.lps != null ? stats.totals.lps.toLocaleString('en-US') : '-');
  const w = stats.window || {};
  const hrs = w.seconds / 3600;
  const span = w.sinceLaunch && w.seconds < 86400 ? `since launch, ${hrs >= 1 ? hrs.toFixed(1) + ' hours' : Math.max(1, Math.round(w.seconds / 60)) + ' minutes'} ago` : 'the last 24 hours';
  const at = new Date(stats.at).toISOString().slice(11, 16);
  const note = $('#dash-note');
  note.classList.toggle('warn', !!stats.partial);
  note.textContent = `On-chain: pools and liquidity read live from the pools; volume, fees and swaps from their Swap events in blocks ${Number(w.fromBlock).toLocaleString('en-US')} to ${Number(w.toBlock).toLocaleString('en-US')} (${span}), as of ${at} UTC.` +
    (stats.partial ? ` ${stats.partial.length} pool${stats.partial.length === 1 ? '' : 's'} could not be read this time and count as zero.` : '');
}

// ---------------------------------------------------------------- views
let render = renderReady, loaded = false;
function setAdv(on) {
  adv = on;
  store.set(ADV_KEY, on ? '1' : '0');
  $('#adv').setAttribute('aria-pressed', String(on));
  if (!loaded) return; // the pools are still loading: they open in this view
  box.classList.toggle('adv', on);
  render = on ? renderAdv : renderLive;
  if (on) loadRanges().then(() => adv && render());
  render();
}
(async function load() {
  try {
    if (!(await live())) { $('#pre-note').hidden = false; rows = readyPairs(); render = renderReady; render(); return; }
    const statsP = loadStats();
    $('#dash').hidden = false; // its tiles wait as skeletons
    $('#adv').hidden = false;
    $('#adv').setAttribute('aria-pressed', String(adv));
    const vs = (await pairs()).map(view);
    usdOf = pricesInUsd(vs);
    if (vs.some((v) => isNative(v.y)) && usdOf(BY_SYM.WETH) == null) usdOf = pricesInUsd(vs, await marketEthUsd());
    rows = vs.sort((a, b) => (usdOf(b.y) ?? 0) * b.tvlY - (usdOf(a.y) ?? 0) * a.tvlY);
    loaded = true;
    setAdv(adv);
    renderDash();
    statsP.then(() => { renderDash(); if (adv) render(); });
  } catch (e) {
    $('#dash').hidden = true; $('#adv').hidden = true;
    box.classList.remove('adv');
    box.innerHTML = `<div class="empty"><b>Could not load the pools</b>${esc(why(e))}. <a href="/app">Try again</a></div>`;
  }
})();

$('#q').addEventListener('input', (e) => { q = e.target.value.trim(); render(); });
$$('[data-f]').forEach((b) => b.addEventListener('click', () => {
  filter = b.dataset.f;
  $$('[data-f]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
  render();
}));
$('#adv').addEventListener('click', () => setAdv(!adv));
box.addEventListener('click', (e) => {
  const b = e.target.closest('[data-sort]');
  if (!b) return;
  const c = COLS.find((x) => x.k === b.dataset.sort);
  sort = sort.k === c.k ? { k: c.k, dir: -sort.dir } : { k: c.k, dir: c.asc ? 1 : -1 };
  store.set(SORT_KEY, JSON.stringify(sort));
  render();
  box.querySelector(`[data-sort="${c.k}"]`)?.focus();
});
