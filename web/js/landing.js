// Landing page: header, reveals, the hero (hero.js), the bin cards (zero slippage, shapes, dynamic fees), the token
// marquee and stock grid with real logos, the numbers (live once pools exist, or a marked example), how it works.
import './shell.js';
import './hero.js';
import { deployments } from './config.js';
import { TOKENS, BY_SYM, STOCKS, ETH } from './tokens.js';
import { $, $$, esc, usd, countTo, tokImg, pairImg } from './util.js';

const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
const small = matchMedia('(max-width: 900px)').matches;
// play an effect class again from its start
function restart(el, cls) { if (!el || reduce) return; el.classList.remove(cls); void el.offsetWidth; el.classList.add(cls); }
// the marquee runs only while it is on screen
{ const live = new IntersectionObserver((es) => { for (const e of es) e.target.toggleAttribute('data-live', e.isIntersecting); }, { rootMargin: '80px 0px' }); $$('.markets').forEach((z) => live.observe(z)); }

// runs fn every ms while el is on screen and the tab is visible (none of the loops below run off screen)
function whileSeen(el, fn, ms) {
  if (!el) return;
  let id = 0, seen = false;
  const go = () => { clearInterval(id); id = 0; if (seen && !document.hidden) id = setInterval(fn, ms); };
  new IntersectionObserver(([e]) => { seen = e.isIntersecting; go(); }, { rootMargin: '60px 0px' }).observe(el);
  document.addEventListener('visibilitychange', go);
}

// ---------------------------------------------------------------- header: solid after the top, scroll progress
(function header() {
  const top = $('#top'), bar = $('#progress');
  let ticking = false;
  const on = () => {
    ticking = false;
    const y = scrollY;
    top.classList.toggle('solid', y > 40);
    const max = document.documentElement.scrollHeight - innerHeight;
    bar.style.transform = `scaleX(${max > 0 ? Math.min(1, y / max) : 0})`;
  };
  addEventListener('scroll', () => { if (!ticking) { ticking = true; requestAnimationFrame(on); } }, { passive: true });
  on();
})();

// ---------------------------------------------------------------- reveals
const io = new IntersectionObserver((es) => {
  for (const e of es) if (e.isIntersecting) { e.target.classList.add('in'); io.unobserve(e.target); }
}, { rootMargin: '0px 0px -12% 0px' });
$$('.reveal, .sec-head').forEach((el) => io.observe(el));

// ---------------------------------------------------------------- the hero's two figures
(function plates() {
  const n = STOCKS.length, all = TOKENS.length; // ETH and WETH count once
  const a = $('#stat-a .v'), b = $('#stat-b .v');
  if (a) { a.textContent = '0'; setTimeout(() => countTo(a, n, (v) => Math.round(v)), 400); }
  if (b) { b.textContent = '0'; setTimeout(() => countTo(b, all, (v) => Math.round(v)), 520); }
})();

// ---------------------------------------------------------------- bins: draw a row of bars
// bins: [{ h: 0..100, k: 'y' | 'x' | 'a', xs: 0..100 (the active bin's share of token X) }]
function drawBins(el, bins) {
  if (!el) return;
  if (el.children.length !== bins.length) el.innerHTML = bins.map(() => '<i></i>').join('');
  bins.forEach((b, i) => {
    const c = el.children[i];
    c.className = b.k;
    c.style.setProperty('--h', b.h.toFixed(1));
    if (b.k === 'a') c.style.setProperty('--xs', Math.round(b.xs)); else c.style.removeProperty('--xs');
  });
}
const bell = (d, s) => Math.exp(-(d * d) / (2 * s * s));
const fmtP = (p) => p.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// ---------------------------------------------------------------- 1. zero slippage inside a bin (an example pool)
// A curve of liquidity around the active bin. Buys eat the active bin's token X at one price (slippage 0.00%) until
// it is empty, then the active bin steps up one bin (+0.10% at bin step 10); after a few bins the flow turns to sells.
(function binsCard() {
  const el = $('#bc-bins'), card = $('#bins-card');
  if (!el) return;
  const tsla = BY_SYM.TSLA, usdg = BY_SYM.USDG;
  $('#bc-pair').innerHTML = pairImg(tsla, usdg, 34);
  const N = small ? 19 : 25, mid = (N - 1) / 2, P0 = 351.24, STEP = 0.001;
  let act = mid, xs = 62, dir = 1, moves = 0;
  const priceEl = $('#bc-price'), swapEl = $('#bc-swap');
  const shape = (i) => 26 + 74 * bell(i - mid, N / 5.2);
  const render = (hit) => {
    drawBins(el, Array.from({ length: N }, (_, i) => ({ h: shape(i), k: i < act ? 'y' : i > act ? 'x' : 'a', xs })));
    priceEl.textContent = fmtP(P0 * Math.pow(1 + STEP, act - mid));
    if (hit != null) restart(el.children[hit], 'hit');
  };
  render();
  if (reduce) return;
  const say = (t) => { swapEl.classList.add('fade'); setTimeout(() => { swapEl.textContent = t; swapEl.classList.remove('fade'); }, 220); };
  whileSeen(card, () => {
    const amt = (0.18 + Math.random() * 0.3).toFixed(2);
    if (dir > 0) {
      xs -= 22 + Math.random() * 12;
      if (xs <= 0) {
        act += 1; xs = 100; moves++;
        render(act); priceEl.className = 'tick-up'; say('Bin emptied, price steps up 0.10%');
        if (moves >= 3) { dir = -1; moves = 0; }
        return;
      }
      render(act); priceEl.className = ''; say(`Buy ${amt} TSLA, slippage 0.00%`);
    } else {
      xs += 22 + Math.random() * 12;
      if (xs >= 100) {
        act -= 1; xs = 0; moves++;
        render(act); priceEl.className = 'tick-down'; say('Bin filled, price steps down 0.10%');
        if (moves >= 3) { dir = 1; moves = 0; }
        return;
      }
      render(act); priceEl.className = ''; say(`Sell ${amt} TSLA, slippage 0.00%`);
    }
  }, 1500);
})();

// ---------------------------------------------------------------- 2. shapes: Spot, Curve, Bid-Ask
(function shapes() {
  const card = $('#shape-card'), el = $('#sc-bins');
  if (!card || !el) return;
  const N = small ? 17 : 21, mid = (N - 1) / 2, P0 = 351.24, STEP = 0.001;
  const NOTE = {
    spot: 'Uniform weights over the range. Same depth at every id.',
    curve: 'Mass stacked at the active id. Deepest where trades clear.',
    bidask: 'Mass moved to the tails, for the big moves either way.',
  };
  const H = {
    spot: () => 62,
    curve: (d) => 10 + 90 * bell(d, N / 6),
    bidask: (d) => 12 + 88 * (1 - bell(d, N / 4.2)),
  };
  $('#sc-min').textContent = fmtP(P0 * Math.pow(1 + STEP, -mid));
  $('#sc-max').textContent = fmtP(P0 * Math.pow(1 + STEP, mid));
  const tabs = $$('[data-s]', card);
  const set = (s) => {
    card.dataset.shape = s;
    tabs.forEach((t) => t.setAttribute('aria-selected', String(t.dataset.s === s)));
    drawBins(el, Array.from({ length: N }, (_, i) => ({ h: H[s](i - mid), k: i < mid ? 'y' : i > mid ? 'x' : 'a', xs: 50 })));
    $('#sc-note').textContent = NOTE[s];
  };
  set('spot');
  let auto = !reduce;
  tabs.forEach((t) => t.addEventListener('click', () => { auto = false; set(t.dataset.s); }));
  const order = ['spot', 'curve', 'bidask'];
  whileSeen(card, () => { if (auto) set(order[(order.indexOf(card.dataset.shape) + 1) % 3]); }, 3200);
})();

// ---------------------------------------------------------------- 3. fees that follow the market
// The swap fee over time: a base fee of 0.10% and a variable part that jumps with each burst of volatility and
// decays back as the market calms (the shape of Liquidity Book's volatility accumulator, not real data).
(function feeCard() {
  const card = $('#fee-card');
  if (!card) return;
  const W = 320, HT = 120, BASE = 0.1, MAX = 0.62, LEN = 64;
  const y = (f) => HT - 8 - (f / MAX) * (HT - 18);
  const series = [];
  let vol = 0, t = 0;
  const step = () => {
    t++;
    if (Math.random() < 0.07 || t % 37 === 0) vol += 0.12 + Math.random() * 0.26; // a burst of volatility
    vol *= 0.9; // decays as the market calms
    series.push(BASE + Math.min(MAX - BASE, vol));
    if (series.length > LEN) series.shift();
  };
  for (let i = 0; i < LEN; i++) step();
  const line = $('#fc-line'), area = $('#fc-area'), fee = $('#fc-fee'), varEl = $('#fc-var'), st = $('#fc-state');
  $('.fc-base', card).setAttribute('y1', y(BASE)); $('.fc-base', card).setAttribute('y2', y(BASE));
  const render = () => {
    const dx = W / (LEN - 1);
    const pts = series.map((f, i) => `${(i * dx).toFixed(1)} ${y(f).toFixed(1)}`);
    line.setAttribute('d', 'M' + pts.join(' L'));
    area.setAttribute('d', `M0 ${HT} L` + pts.join(' L') + ` L${W} ${HT} Z`);
    const now = series[series.length - 1], v = now - BASE;
    fee.textContent = now.toFixed(2) + '%';
    varEl.textContent = v.toFixed(2) + '%';
    const hot = v >= 0.05;
    st.textContent = hot ? 'Volatile market, fee up' : 'Calm market';
    st.classList.toggle('hot', hot);
  };
  render();
  if (!reduce) whileSeen(card, () => { step(); render(); }, 260);
})();

// ---------------------------------------------------------------- markets: marquee rows and the stock grid
(function markets() {
  const chip = (t) => `<span class="tk-chip${t.k === 'stock' ? ' stock' : ''}">${tokImg(t, 30)}<b>${esc(t.s)}</b><small>${esc(t.n)}</small></span>`;
  const row = (list) => { const h = list.map(chip).join(''); return h + h; }; // twice, for a seamless loop
  // three rows of stock tokens, ETH and USDG riding along in the first two
  const third = Math.ceil(STOCKS.length / 3);
  const a = $('#mq-a'), b = $('#mq-b'), c = $('#mq-c');
  if (a) a.innerHTML = row([ETH, ...STOCKS.slice(0, third)]);
  if (b) b.innerHTML = row([BY_SYM.USDG, ...STOCKS.slice(third, 2 * third)]);
  if (c) c.innerHTML = row(STOCKS.slice(2 * third));
  const grid = $('#stock-grid');
  if (!grid) return;
  grid.innerHTML = STOCKS.map((t, i) => `<a class="stk" href="/app?q=${encodeURIComponent(t.s)}" style="--i:${i}">${tokImg(t, 40)}<b>${esc(t.n)}</b><small>${esc(t.s)}${t.u && t.u !== t.s ? ' &middot; ' + esc(t.u) : ''}</small><span class="iss">${esc(t.i)}</span></a>`).join('');
  if (reduce) return;
  const gio = new IntersectionObserver(([e]) => { if (e.isIntersecting) { $$('.stk', grid).forEach((s) => s.classList.add('in-view')); gio.disconnect(); } }, { rootMargin: '0px 0px -10% 0px' });
  gio.observe(grid);
})();

// ---------------------------------------------------------------- numbers: live once pools exist, or a marked example
// The live view reads every pool from the lens once the contracts are live (pool count, liquidity in dollars: USDG
// at $1, ETH at its market price), and volume, LP fees and fee APR over 24 hours from /api/stats (the pairs' Swap
// events); those read "-" when the stats cannot be read. Until the contracts are live it says so. The toggle swaps in
// a marked example of 12 pools; it is never stored.
async function fromLens() {
  const [{ pairs, view, request, isNative }, { priceTable }] = await Promise.all([import('./chain.js'), import('./pricepaths.js')]);
  const statsP = fetch('/api/stats', { signal: AbortSignal.timeout(25000) }).then((r) => (r.ok ? r.json() : null)).then((s) => (s && s.ok && s.pairs ? s : null)).catch(() => null);
  const vs = (await pairs()).map(view);
  const usdg = BY_SYM.USDG.a.toLowerCase();
  let ethUsd = null;
  if (vs.some((v) => isNative(v.y))) ethUsd = (await priceTable(request, await (await fetch('/data/price-paths.json', { cache: 'no-cache' })).json())).ethUsd;
  const usdOf = (v) => (v.y.a.toLowerCase() === usdg ? 1 : isNative(v.y) ? ethUsd : null);
  const stats = await statsP;
  const rows = vs.map((v) => {
    const u = usdOf(v), s = stats?.pairs?.[v.pair.toLowerCase()], tvl = (u || 0) * v.tvlY;
    const vol = s && s.volY != null && u != null ? s.volY * u : null;
    const lpFees = s && s.feesY != null && u != null ? (s.feesY - s.protocolFeesY) * u : null;
    return { x: isNative(v.x) ? 'ETH' : v.x.s, y: isNative(v.y) ? 'ETH' : v.y.s, step: Number(v.binStep), tvl, vol, lpFees, apr: tvl > 0 && lpFees != null ? (lpFees / tvl) * 36500 : null };
  });
  const sum = (k) => (stats ? rows.reduce((a, r) => a + (r[k] ?? 0), 0) : null);
  return { pools: vs.length, tvl: rows.reduce((a, r) => a + r.tvl, 0), vol: sum('vol'), fees: sum('lpFees'), top: rows.sort((a, b) => b.tvl - a.tvl).slice(0, 5) };
}
const EXAMPLE = {
  pools: 12, tvl: 1843000, vol: 3266000, fees: 7920,
  top: [
    { x: 'NVDA', y: 'USDG', step: 10, tvl: 412000, vol: 968000, apr: 61.2 },
    { x: 'TSLA', y: 'USDG', step: 25, tvl: 318000, vol: 744000, apr: 88.4 },
    { x: 'ETH', y: 'USDG', step: 10, tvl: 296000, vol: 511000, apr: 47.9 },
    { x: 'SPY', y: 'USDG', step: 5, tvl: 254000, vol: 302000, apr: 19.6 },
    { x: 'QQQ', y: 'USDG', step: 5, tvl: 188000, vol: 214000, apr: 21.3 },
  ],
};
let live = { pools: 0, tvl: 0, vol: 0, fees: 0, top: [] }, example = false, launched = false, counted = false;
// a pool side by symbol: WETH shows as ETH, as in the app; an unlisted symbol gets the Palantius mark
const tokOf = (s) => (s === 'ETH' || s === 'WETH' ? ETH : BY_SYM[s]) || { s: String(s || '?'), logo: '/brand/sun-96.webp' };
function renderNumbers() {
  const d = example ? EXAMPLE : live;
  const grid = $('#num-grid'), tp = $('#top-pools');
  grid.dataset.view = tp.dataset.view = example ? 'example' : 'live';
  const run = counted || example;
  const put = (id, v, f) => { const el = $(id); if (v == null) { el.dataset.v = 0; el.textContent = '-'; } else if (run) countTo(el, v, f, 1100); else { el.dataset.v = v; el.textContent = f(v); } };
  put('#n-pools', d.pools, (v) => Math.round(v).toLocaleString('en-US'));
  const money = (v) => (v < 0.5 ? '$0' : usd(v));
  put('#n-tvl', d.tvl, money);
  put('#n-vol', d.vol, money);
  put('#n-fees', d.fees, money);
  $('#n-pools-s').textContent = example ? 'Example pools on Robinhood Chain' : launched ? 'Open on Robinhood Chain' : 'Open when the contracts go live';
  const list = $('#tp-list');
  list.classList.toggle('no-apr', d.top.some((p) => p.apr == null)); // phones then show liquidity, not an empty APR
  if (!d.top.length) {
    list.innerHTML = `<p class="tp-empty">${launched ? 'No pools yet. Open the first one from the app.' : 'The first pools open when the Palantius contracts are live on Robinhood Chain.'}</p>`;
    return;
  }
  list.innerHTML = '<div class="tp-row th"><span style="text-align:left">Pool</span><span>TVL</span><span>Volume 24h</span><span>Fee APR</span></div>' +
    d.top.map((p) => {
      const x = tokOf(p.x), y = tokOf(p.y);
      return `<div class="tp-row"><div class="pr">${pairImg(x, y, 30)}<div><b>${esc(x.s)} / ${esc(y.s)}</b><small>Bin step ${p.step}</small></div></div><span>${usd(p.tvl)}</span><span>${p.vol == null ? '-' : usd(p.vol)}</span><span class="apr">${p.apr == null ? '-' : p.apr.toFixed(1) + '%'}</span></div>`;
    }).join('');
}
(async function numbers() {
  const dep = await deployments();
  launched = !!dep.launched;
  if (launched) {
    $('#since-label').textContent = 'Live on Robinhood Chain';
    try { live = await fromLens(); } catch { /* the chain did not answer: zeros */ }
  }
  renderNumbers();
  const nio = new IntersectionObserver(([e]) => { if (e.isIntersecting) { counted = true; renderNumbers(); nio.disconnect(); } }, { rootMargin: '0px 0px -15% 0px' });
  nio.observe($('#num-grid'));
})();
$('#ex-toggle')?.addEventListener('click', (e) => {
  example = !example;
  e.currentTarget.setAttribute('aria-pressed', String(example));
  e.currentTarget.textContent = example ? 'Back to live numbers' : 'See an example: 12 pools';
  $('#ex-line').hidden = !example;
  renderNumbers();
});

// ---------------------------------------------------------------- how it works: the pinned stage follows the steps
(function how() {
  const stage = $('#stage'), steps = $$('.step');
  if (!stage || !steps.length) return;
  $('#hs-x').innerHTML = tokImg(BY_SYM.NVDA, 30) + 'NVDA';
  $('#hs-y').innerHTML = tokImg(BY_SYM.USDG, 30) + 'USDG';
  const N = small ? 17 : 21, mid = (N - 1) / 2;
  const curve = (on) => drawBins($('#hs-bins'), Array.from({ length: N }, (_, i) => ({ h: on ? 10 + 90 * bell(i - mid, N / 6) : 2, k: i < mid ? 'y' : i > mid ? 'x' : 'a', xs: 50 })));
  curve(false);
  const set = (n) => {
    if (stage.dataset.step === String(n)) return;
    stage.dataset.step = n;
    steps.forEach((s) => s.classList.toggle('on', s.dataset.step === String(n)));
    if (n === '1') { curve(false); setTimeout(() => curve(true), 60); }
    if (n === '2') { swaps = 0; fees = 0; }
  };
  const sio = new IntersectionObserver((es) => {
    for (const e of es) if (e.isIntersecting) set(e.target.dataset.step);
  }, { rootMargin: '-45% 0px -45% 0px' });
  steps.forEach((s) => sio.observe(s));
  steps[0].classList.add('on');
  // scene 0: the bin step chips; scene 2: an example position earning as swaps cross it
  const chips = $$('#hs-steps span'), seq = [3, 4, 2, 3];
  let k = 0, swaps = 0, fees = 0;
  const sw = $('#hs-swaps'), fe = $('#hs-fees'), bar = $('#hs-bar');
  if (reduce) { sw.textContent = '148'; fe.textContent = '$36.20'; bar.style.width = '64%'; return; }
  whileSeen(stage, () => {
    const s = stage.dataset.step;
    if (s === '0') { k = (k + 1) % seq.length; chips.forEach((c, i) => c.classList.toggle('on', i === seq[k])); }
    if (s === '2') {
      const n = 1 + Math.floor(Math.random() * 3);
      swaps += n; fees += n * (0.12 + Math.random() * 0.3);
      if (swaps > 220) { swaps = 0; fees = 0; }
      sw.textContent = swaps.toLocaleString('en-US');
      fe.textContent = '$' + fees.toFixed(2);
      bar.style.width = Math.min(100, (swaps / 220) * 100).toFixed(1) + '%';
      restart(fe, 'bump');
    }
  }, 700);
})();
