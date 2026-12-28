// A pool (/pool/<address>), laid out as a trading terminal:
//   left    the pool: the pair and a switcher, the pool price and reserves, the liquidity distribution, fees and the
//           active bin
//   center  the swap price over time (from the pair's Swap events) with the range being set and the wallet's bins as
//           bands; under it the wallet's positions (runs of adjacent bins) and its history (its deposits and
//           withdrawals, from the pair's own events)
//   right   Add (amounts, auto-fill, Spot / Curve / Bid-Ask, a dot grid of the deposit over the wallet's bins, a range
//           slider, min and max price), Withdraw (all or part of the wallet's bins: a range, one token's bins, a share)
//           and Swap
// In one column (phones, up to 860 px) the order is the pool (pair, price, bins), the action panel, the chart, the
// positions, then the reserves and the fee table in a panel of their own (placeDetails moves them).
// Reads go through the lens and /api/rpc; every write is a transaction the connected wallet signs. WETH is shown as
// ETH: the router's NATIVE functions wrap and unwrap it, so the wallet spends and gets plain ETH.
import { toast, connectWallet, wallet } from './shell.js';
import { $, $$, esc, pairImg, ago } from './util.js';
import {
  live, dep, read, request, pair, pairs, view, sym, logoOf, isNative, fmt, parse, toNum, fmtPrice, pct, balance, approve,
  send, deadline, why, me, explorer, WNATIVE,
} from './chain.js';
import {
  buildDistribution, previewAmounts, liquidityParameters, swapPath, withSlippage, priceFromId, idFromPrice, matchAmount,
  withdrawSelection, removeLiquidityCall, event, decodeLog, unpackAmounts,
} from './dlmm/index.js';
import { dotGrid, RangeSlider, priceChart } from './pool-draw.js';

const root = $('#pool-root');
const addr = (location.pathname.split('/')[2] || new URLSearchParams(location.search).get('p') || '').toLowerCase();
const SPAN = 100; // bins on each side of the price the add range can reach
const DOM_MIN = 40; // the add slider shows at least this many bins on each side of the price
const MINI = 30; // bins on each side in the left column's distribution
const GAS_KEEP = 10n ** 15n; // Max leaves 0.001 ETH for gas (a 21-bin deposit costs about 0.00005 ETH at 0.02 gwei)
const WINDOWS = { '1d': 86400, '7d': 7 * 86400, '30d': 30 * 86400 };
const BLOCKS_PER_SEC = 9; // Robinhood Chain makes about 9 blocks a second
const SWAP = event('LBPair', 'Swap');
const DEPOSIT = event('LBPair', 'DepositedToBins');
const WITHDRAW = event('LBPair', 'WithdrawnFromBins');
const BATCH = event('LBPair', 'TransferBatch');
const ZERO_TOPIC = '0x' + '0'.repeat(64);

let D, P, X, Y;
let bins = []; // the pool's bins around the price: { id, vx, vy, v } (values in token Y at the bin's price)
let held = []; // the wallet's bins (lens UserBin, id as a Number)
let heldMap = new Map();
let strategy = 'spot', slip = 50, dirXY = true, tab = 'add', ptab = 'pos', tf = '7d';
const add = { lo: -10, hi: 10, auto: true, driver: null }; // the range as offsets from the active bin
const wd = { lo: 0, hi: 0, side: 'both', pct: 100, touched: false };
const bal = { x: 0n, y: 0n };
let swaps = null; // { points: [{ t, p, tx }], now } or { error }
let addSlider, wdSlider, addBars = null, dom = DOM_MIN; // dom: the add slider's reach on each side, kept still while dragging

const fail = (title, text) => { root.innerHTML = `<div class="panel empty"><b>${esc(title)}</b>${text}</div>`; };
const tk = (t, s = 22) => `<span class="tk-l" style="--s:${s}px"><img src="${esc(logoOf(t) || '/brand/sun-96.webp')}" alt="" width="${s}" height="${s}"></span>${esc(sym(t))}`;
const st = (id, msg, cls = '') => { const el = $(id); el.className = 'status ' + cls; el.innerHTML = msg; };
const txLink = (h, text = 'view on the explorer') => `<a href="${explorer('tx', h)}" target="_blank" rel="noopener">${text}</a>`;
const prices = new Map();
const pY = (id) => { let p = prices.get(id); if (p === undefined) { p = priceFromId(id, P.binStep, X.d, Y.d); prices.set(id, p); } return p; }; // Y per X
const unit = () => `${sym(Y)} per ${sym(X)}`;
const signed = (v) => `${v >= 0 ? '+' : '-'}${Math.abs(v).toFixed(2)}%`;
const debounce = (f, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => f(...a), ms); }; };
// a raw amount as input text: plain digits, at most 8 decimals, rounded down
function amtText(raw, t) {
  const v = BigInt(raw), base = 10n ** BigInt(t.d);
  const f = (v % base).toString().padStart(t.d, '0').slice(0, Math.min(t.d, 8)).replace(/0+$/, '');
  return `${v / base}${f ? '.' + f : ''}`;
}

(async function init() {
  if (!/^0x[0-9a-f]{40}$/.test(addr)) return fail('No such pool', 'This address is not a pool. <a href="/app">See all pools</a>');
  if (!(await live())) return fail('The contracts are not live yet', 'Palantius opens on Robinhood Chain soon. Pools appear here the moment they exist. <a href="/app">See the pairs ready to open</a>');
  D = await dep();
  try { P = view(await pair(addr)); } catch (e) { return fail('No such pool', `${esc(why(e))}. <a href="/app">See all pools</a>`); }
  X = P.x; Y = P.y;
  root.innerHTML = $('#pool-tpl').innerHTML;
  $('#pt-pos-b').innerHTML = '<div class="pt-empty-in"><span class="skel"></span></div>';
  document.title = `${sym(X)} / ${sym(Y)} | Palantius`;
  placeDetails(); oneCol.addEventListener('change', placeDetails);
  head(); locksley();
  setupSwitcher(); setupAdd(); setupWithdraw(); setupSwap(); setupTabs(); setupChart();
  try { await loadBins(); } catch (e) { toast(why(e)); }
  addPreview();
  wallet.onChange(() => { balances(); position(); history(); });
  balances(); position(); loadSwaps();
  addEventListener('resize', debounce(() => { addPreview(); wdPreview(); drawMini(); }, 120));
})();

// ---------------------------------------------------------------- left: the pool
function head() {
  $('#pp-pair').innerHTML = pairImg({ ...X, logo: logoOf(X) || '/brand/sun-96.webp' }, { ...Y, logo: logoOf(Y) || '/brand/sun-96.webp' }, 38);
  $('#pp-name').textContent = `${sym(X)} / ${sym(Y)}`;
  $('#pp-chips').innerHTML = `<span class="chip-s hot">Bin step ${P.binStep}</span><span class="chip-s">Fee ${pct(P.fees.baseFee)}</span>`;
  $('#pp-price').textContent = fmtPrice(P.price);
  $('#pp-price-l').textContent = unit();
  const vx = toNum(P.reserveX, X.d) * P.price, vy = toNum(P.reserveY, Y.d);
  const share = vx + vy > 0 ? Math.round((vx / (vx + vy)) * 100) : 50;
  $('#pp-res').innerHTML = `<div class="pt-r"><span class="pt-tok">${tk(X, 18)}</span><b>${fmt(P.reserveX, X.d)}</b></div>`
    + `<div class="pt-r"><span class="pt-tok">${tk(Y, 18)}</span><b>${fmt(P.reserveY, Y.d)}</b></div>`
    + `<div class="pt-ratio" title="Each token's share of the pool, valued at the pool price"><i style="width:${share}%"></i></div>`
    + `<div class="pt-ratio-l"><span>${share}% ${esc(sym(X))}</span><span>${100 - share}% ${esc(sym(Y))}</span></div>`;
  $('#lg-x').textContent = sym(X); $('#lg-y').textContent = sym(Y);
  const rows = [
    ['Bin step', `${P.binStep} <small>${(P.binStep / 100).toFixed(2)}% per bin</small>`],
    ['Base fee', pct(P.fees.baseFee)],
    ['Variable fee now', pct(P.fees.variableFee)],
    ['Fee now', `<b class="hot">${pct(P.fees.totalFee)}</b>`],
    ['Protocol share', `${P.fees.protocolShare / 100}% of fees`],
    ['Active bin', `${P.activeId}`],
    ['Pool', `<a href="${explorer('address', P.pair)}" target="_blank" rel="noopener">${P.pair.slice(0, 6)}...${P.pair.slice(-4)}</a>`],
  ];
  $('#pp-params').innerHTML = rows.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join('');
}
// Locksley check (Stock Token pools): is the token on Robinhood's official Stock Token list, the reference stock's last
// close and whether minting is open, and recent company news. Read through /api/locksley from OffRouter's Locksley
// tools (the data side of Locksley-27b, OffRouter's model for Robinhood Chain). Read-only, and no buy or sell calls.
async function locksley() {
  const box = $('#pp-lock'), t = X.k === 'stock' ? X : Y.k === 'stock' ? Y : null;
  if (!box || !t) return;
  box.hidden = false;
  box.innerHTML = `<div class="pt-h"><h2>Locksley check</h2><a class="pt-lock-by" href="https://huggingface.co/OffRouter/locksley-27b" target="_blank" rel="noopener">by OffRouter</a></div><p class="pt-lock-m"><span class="skel"></span></p>`;
  let r = null;
  try { const q = await fetch(`/api/locksley?token=${t.a.toLowerCase()}`); r = await q.json(); } catch { r = null; }
  if (!r || !r.ok) { box.querySelector('.pt-lock-m').textContent = 'Locksley did not answer just now. The rest of the page reads the chain as usual.'; return; }
  const rows = [];
  rows.push(r.official
    ? `<li class="ok"><i aria-hidden="true"></i><span><b>Official Stock Token</b><small>${esc(r.ticker || sym(t))} on Robinhood's list${r.issuer ? `, issued by ${esc(r.issuer)}` : ''}</small></span></li>`
    : `<li class="bad"><i aria-hidden="true"></i><span><b>Not on Robinhood's official list</b><small>Check the address before you add liquidity</small></span></li>`);
  const q = r.quote;
  if (q && q.refClose != null) rows.push(`<li><span>Reference last close<small>${esc(q.refSource ? 'Chainlink, market hours' : 'reference feed')}</small></span><b>${q.refClose.toLocaleString('en-US', { maximumFractionDigits: 2 })} USD</b></li>`);
  if (q && q.mintingOpen != null) rows.push(`<li><span>Minting</span><b>${q.mintingOpen ? 'Open' : 'Closed'}</b></li>`);
  if (q && q.multiplier != null && q.multiplier !== 1) rows.push(`<li><span>Multiplier</span><b>${esc(String(q.multiplier))}</b></li>`);
  const news = (r.news || []).map((n) => `<a href="${esc(n.url)}" target="_blank" rel="noopener nofollow">${esc(n.headline)}<small>${n.daysAgo == null ? '' : n.daysAgo === 0 ? 'today' : n.daysAgo === 1 ? '1 day ago' : `${n.daysAgo} days ago`}</small></a>`).join('');
  box.innerHTML = `<div class="pt-h"><h2>Locksley check</h2><a class="pt-lock-by" href="https://huggingface.co/OffRouter/locksley-27b" target="_blank" rel="noopener">by OffRouter</a></div>`
    + `<ul class="pt-lock-l">${rows.join('')}</ul>`
    + (news ? `<div class="pt-lock-n"><h3>${esc(r.name || r.ticker || 'Company')} news</h3>${news}</div>` : '')
    + `<p class="pt-lock-f">From OffRouter's <a href="https://offrouter.org" target="_blank" rel="noopener">Locksley tools</a>, read ${esc(ago(Date.parse(r.at) / 1000))}. Read-only, never a buy or sell call.</p>`;
}
async function loadBins() {
  const r = await read(D.lens, 'PalantiusLens', 'getBinsAround', [P.pair, SPAN, SPAN]);
  P.activeId = Number(r.activeId);
  bins = r.bins.map((b) => {
    const id = Number(b.id), vx = toNum(b.reserveX, X.d) * pY(id), vy = toNum(b.reserveY, Y.d);
    return { id, vx, vy, v: vx + vy };
  });
  addBars = null;
  drawMini();
}
// The bins grow in once, from the pool price outwards (css/pool.css .pt-mini.grow, held while the site's entrance
// plays); later draws keep the bars and change their heights and colours, which the bars' transitions animate.
let grown = false;
function drawMini() {
  const el = $('#pp-bins'), tag = $('#pp-tag'), A = P.activeId;
  const list = bins.filter((b) => Math.abs(b.id - A) <= MINI);
  if (!el || !list.length) return;
  const max = Math.max(...list.map((b) => b.v), 1e-18);
  const i = list.findIndex((b) => b.id === A);
  if (el.children.length !== list.length) el.innerHTML = '<i></i>'.repeat(list.length);
  list.forEach((b, k) => {
    const c = el.children[k];
    c.className = (b.id < A ? 'y' : b.id > A ? 'x' : 'a') + (heldMap.has(b.id) ? ' mine' : '');
    c.style.setProperty('--h', b.v > 0 ? Math.max(3, (b.v / max) * 100).toFixed(1) : '1.5');
    c.style.setProperty('--xs', b.id === A && b.v > 0 ? Math.round((b.vx / b.v) * 100) : 50);
    c.style.setProperty('--d', Math.abs(k - i));
    c.title = `Bin ${b.id}: ${fmtPrice(pY(b.id))}`;
  });
  if (!grown) {
    grown = true;
    el.classList.add('grow'); tag.classList.add('in');
    let n = 0;
    const end = () => { if (++n >= el.children.length) { el.classList.remove('grow'); el.removeEventListener('animationend', end); } };
    el.addEventListener('animationend', end);
    tag.addEventListener('animationend', () => tag.classList.remove('in'), { once: true }); // done: drawn as before, no layer
  }
  tag.textContent = `Pool price ${fmtPrice(P.price)}`;
  // over the active bin; near an edge it stays inside the chart and its arrow still points at the bin
  const W = el.clientWidth, tw = tag.offsetWidth, cx = ((i + 0.5) / list.length) * W;
  const at = W > tw ? Math.max(tw / 2, Math.min(W - tw / 2, cx)) : cx;
  tag.style.left = `${at === cx || !W ? ((i + 0.5) / list.length) * 100 : (at / W) * 100}%`;
  tag.style.setProperty('--ar', `calc(50% + ${(cx - at).toFixed(1)}px)`);
  $('#ax-min').textContent = fmtPrice(pY(list[0].id));
  $('#ax-max').textContent = fmtPrice(pY(list[list.length - 1].id));
}
// one column (up to 860 px): the reserves and the fee table go to their own panel under the positions, so the pool, its
// price and its bins sit right above the action panel; wider, they go back to the left column
const oneCol = matchMedia('(max-width: 860px)');
function placeDetails() {
  const more = $('#pt-more'), res = $('#pp-res'), params = $('#pp-params');
  if (!more || !res || !params) return;
  const lock = $('#pp-lock');
  if (oneCol.matches) { more.append(res, params); if (lock) more.append(lock); more.hidden = false; } else { $('.pt-price').after(res); $('.pt-dist').after(params); if (lock) params.after(lock); more.hidden = true; }
}
function setupSwitcher() {
  const btn = $('#pp-switch'), box = $('#pp-pairs');
  let loaded = false;
  const close = () => { box.hidden = true; btn.setAttribute('aria-expanded', 'false'); };
  btn.addEventListener('click', async (e) => {
    e.stopPropagation();
    if (!box.hidden) return close();
    box.hidden = false; btn.setAttribute('aria-expanded', 'true');
    if (loaded) return;
    box.innerHTML = '<p class="pt-pairs-m"><span class="skel"></span></p>';
    try {
      const list = (await pairs()).map(view);
      loaded = true;
      box.innerHTML = `<p class="pt-pairs-m">Pools on Palantius</p>` + list.map((v) => {
        const logo = (t) => ({ ...t, logo: logoOf(t) || '/brand/sun-96.webp' });
        return `<a href="/pool/${v.pair}"${v.pair.toLowerCase() === addr ? ' aria-current="page"' : ''}>${pairImg(logo(v.x), logo(v.y), 20)}<b>${esc(sym(v.x))} / ${esc(sym(v.y))}</b><span class="chip-s">${v.binStep}</span></a>`;
      }).join('');
    } catch (err) { box.innerHTML = `<p class="pt-pairs-m">${esc(why(err))}</p>`; }
  });
  document.addEventListener('click', (e) => { if (!box.hidden && !e.target.closest('.pt-pair')) close(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !box.hidden) { close(); btn.focus(); } });
}

// ---------------------------------------------------------------- tabs
function setTab(name) {
  tab = name;
  $$('[data-tab]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === name)));
  $$('[data-body]').forEach((b) => { b.hidden = b.dataset.body !== name; });
  if (name === 'wd') wdPreview();
  if (name === 'add') addPreview();
  drawChart();
}
function setupTabs() {
  $$('[data-tab]').forEach((b) => b.addEventListener('click', () => setTab(b.dataset.tab)));
  $$('[data-ptab]').forEach((b) => b.addEventListener('click', () => {
    ptab = b.dataset.ptab;
    $$('[data-ptab]').forEach((x) => x.setAttribute('aria-selected', String(x === b)));
    $('#pt-pos-b').hidden = ptab !== 'pos'; $('#pt-hist-b').hidden = ptab !== 'hist';
    if (ptab === 'hist') history();
  }));
  $$('#slip button').forEach((b) => b.addEventListener('click', () => {
    slip = Number(b.dataset.v);
    $$('#slip button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
    quote(); wdPreview();
  }));
}
// brings the action panel into view, under the sticky header (on phones it sits under the pool's bins, above the chart;
// on wide screens beside the chart)
function showPanel(name) {
  setTab(name);
  const r = $('#pt-act').getBoundingClientRect(), hb = Math.max(0, document.querySelector('header')?.getBoundingClientRect().bottom || 0);
  if (r.top < hb + 8 || r.top > innerHeight - 120) scrollTo({ top: scrollY + r.top - hb - 12, behavior: 'smooth' });
}

// ---------------------------------------------------------------- the wallet
async function balances() {
  const a = me();
  const [bx, by] = a ? await Promise.all([balance(X, a).catch(() => 0n), balance(Y, a).catch(() => 0n)]) : [0n, 0n];
  bal.x = bx; bal.y = by;
  const s = (t, v) => (a ? `Balance ${fmt(v, t.d)}` : 'No wallet connected');
  $('#ax-bal').textContent = s(X, bx); $('#ay-bal').textContent = s(Y, by);
  swapLabels(); notes();
}
let posSeq = 0, posErr = null, posBusy = false;
async function position() {
  const a = me(), seq = ++posSeq;
  let list = [], err = null;
  posBusy = !!a;
  if (a && !held.length) { positions(); wdPreview(); }
  if (a) {
    try {
      const r = await read(D.lens, 'PalantiusLens', 'getUserBinsAround', [P.pair, a, 500, 500]);
      list = r.bins.filter((b) => BigInt(b.balance) > 0n).map((b) => ({ ...b, id: Number(b.id) }));
    } catch (e) { err = e; }
  }
  if (seq !== posSeq) return;
  held = list; posErr = err; posBusy = false;
  heldMap = new Map(held.map((b) => [b.id, b]));
  if (held.length) {
    const lo = held[0].id, hi = held[held.length - 1].id;
    if (!wd.touched || wd.hi < lo || wd.lo > hi) { wd.lo = lo; wd.hi = hi; }
    wd.lo = Math.max(wd.lo, lo); wd.hi = Math.min(wd.hi, hi);
  }
  positions(); wdPreview(); addPreview(); drawMini();
}

// ---------------------------------------------------------------- add liquidity
const SHAPES = { spot: 'The same amount in every bin', curve: 'Most of it near the pool price', bidask: 'Most of it at the range edges' };
function setupAdd() {
  $('#ax-l').textContent = sym(X); $('#ay-l').textContent = sym(Y);
  $('#ax-t').innerHTML = tk(X); $('#ay-t').innerHTML = tk(Y);
  $$('[data-s]').forEach((b) => b.addEventListener('click', () => {
    strategy = b.dataset.s;
    $$('[data-s]').forEach((x) => x.setAttribute('aria-checked', String(x === b)));
    addPreview();
  }));
  $('#ax').addEventListener('input', () => { add.driver = 'x'; addPreview(); });
  $('#ay').addEventListener('input', () => { add.driver = 'y'; addPreview(); });
  const maxOf = (t, v) => (isNative(t) ? (v > GAS_KEEP ? v - GAS_KEEP : 0n) : v); // keep a little ETH for gas
  $$('.pt-pcts[data-for=x] button, .pt-pcts[data-for=y] button').forEach((b) => b.addEventListener('click', () => {
    const side = b.parentElement.dataset.for, t = side === 'x' ? X : Y, v = maxOf(t, side === 'x' ? bal.x : bal.y);
    $(side === 'x' ? '#ax' : '#ay').value = amtText((v * BigInt(b.dataset.p)) / 100n, t);
    add.driver = side; addPreview();
  }));
  $('#auto').addEventListener('click', () => {
    add.auto = !add.auto;
    $('#auto').setAttribute('aria-checked', String(add.auto));
    addPreview();
  });
  addSlider = new RangeSlider($('#ad-range'), {
    names: ['Min price', 'Max price'],
    text: (id) => `${fmtPrice(pY(id))} ${unit()}`,
    onInput: (lo, hi) => { add.lo = lo - P.activeId; add.hi = hi - P.activeId; addPreview(); },
  });
  const priceIn = (sel, which) => {
    const go = () => {
      const v = Number(String($(sel).value).replace(/,/g, ''));
      if (!(v > 0)) return addPreview();
      let id;
      try { id = idFromPrice(String($(sel).value).replace(/,/g, ''), P.binStep, X.d, Y.d); } catch { return addPreview(); }
      const off = Math.max(-SPAN, Math.min(SPAN, id - P.activeId));
      if (which === 'lo') { add.lo = off; if (add.hi < off) add.hi = off; } else { add.hi = off; if (add.lo > off) add.lo = off; }
      addPreview(true);
    };
    $(sel).addEventListener('change', go);
    $(sel).addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); go(); } });
  };
  priceIn('#mm-min', 'lo'); priceIn('#mm-max', 'hi');
  $('#add-btn').addEventListener('click', addLiquidity);
}
function notes() {
  const n = (inp, t, have) => {
    const s = $(inp).value.trim(), v = parse(s, t.d);
    if (s && v === null) return 'Not a valid amount';
    if (v && me() && v > have) return 'More than your balance';
    return '';
  };
  $('#ax-note').textContent = n('#ax', X, bal.x);
  $('#ay-note').textContent = n('#ay', Y, bal.y);
}
// The add panel: auto-fill, the distribution the router will get, the dot grid over the wallet's bins, the slider,
// min and max, and the chart's band. `force` rewrites the min and max fields even while one has focus.
function addPreview(force = false) {
  if (!P || !$('#ad-dots')) return;
  const A = P.activeId, lo = A + add.lo, hi = A + add.hi;
  const onlyX = lo > A, onlyY = hi < A; // a range wholly above the price takes token X only, wholly below token Y only
  $('#ax').disabled = onlyY; $('#ay').disabled = onlyX;
  $('#am-x').classList.toggle('off', onlyY); $('#am-y').classList.toggle('off', onlyX);
  if (onlyY) $('#ax').value = '';
  if (onlyX) $('#ay').value = '';
  const two = !onlyX && !onlyY;
  $('#auto').disabled = !two;
  if (add.auto && two && add.driver) {
    const [src, dst, ts, td] = add.driver === 'x' ? ['#ax', '#ay', X, Y] : ['#ay', '#ax', Y, X];
    const v = parse($(src).value, ts.d);
    if (v && v > 0n) {
      const other = matchAmount({ strategy, activeId: A, minId: lo, maxId: hi, binStep: P.binStep, [add.driver === 'x' ? 'amountX' : 'amountY']: v });
      $(dst).value = other === null ? '' : amtText(other, td);
    } else if (!$(src).value.trim()) $(dst).value = '';
  }
  $('#auto-note').textContent = !two ? `This range is ${onlyX ? 'above' : 'below'} the pool price: ${sym(onlyX ? X : Y)} only`
    : add.auto ? 'Type one amount, the other follows the shape' : 'Off: any mix, or one token only';
  notes();
  const ax = parse($('#ax').value, X.d) ?? 0n, ay = parse($('#ay').value, Y.d) ?? 0n;
  const typed = ax > 0n || ay > 0n;
  const range = { strategy, activeId: A, minId: lo, maxId: hi };
  let d, thin = false;
  try { d = buildDistribution(typed ? { ...range, amountX: ax, amountY: ay } : range); } catch { d = buildDistribution(range); thin = true; }
  const nx = typed && !thin ? ax : 10n ** BigInt(X.d);
  const ny = typed && !thin ? ay : parse(pY(A).toFixed(Math.min(Y.d, 12)), Y.d) || 1n;
  const pv = previewAmounts(d, nx, ny);
  const fresh = new Map(pv.bins.map((b) => [b.id, { x: toNum(b.amountX, X.d) * pY(b.id), y: toNum(b.amountY, Y.d) }]));
  // the grid: the range, with the active bin when it is close by
  let wlo = lo, whi = hi;
  if (A >= lo - 8 && A <= hi + 8) { wlo = Math.min(lo, A); whi = Math.max(hi, A); }
  const cols = [];
  for (let id = wlo; id <= whi; id++) {
    const parts = {}, h = heldMap.get(id), f = fresh.get(id);
    if (h) parts.outline = { x: toNum(h.amountX, X.d) * pY(id), y: toNum(h.amountY, Y.d) };
    if (f && (f.x > 0 || f.y > 0)) parts.fill = f;
    cols.push({ id, parts });
  }
  const g = dotGrid($('#ad-dots'), { cols, mode: typed && !thin ? 'stack' : 'overlay', active: A });
  const mineIn = cols.some((c) => c.parts.outline);
  $('#ad-dots-f').innerHTML = `<span class="lg x"><i></i>${esc(sym(X))}</span><span class="lg y"><i></i>${esc(sym(Y))}</span>`
    + (mineIn ? '<span class="lg o"><i></i>Your bins now</span>' : '')
    + `<span class="pt-dots-n">${typed && !thin ? '' : 'Shape only until you type an amount'}${g.perCol > 1 ? `${typed && !thin ? '' : ', '}1 column = ${g.perCol} bins` : ''}</span>`;
  if (!addBars || addBars.key !== `${A}:${bins.length}:${posSeq}` || force) {
    const far = held.length ? Math.max(Math.abs(held[0].id - A), Math.abs(held[held.length - 1].id - A)) : 0;
    dom = Math.min(SPAN, Math.max(DOM_MIN, Math.abs(add.lo) + 6, Math.abs(add.hi) + 6, far + 4));
    addBars = bins.map((b) => ({ id: b.id, v: b.v, side: b.id > A ? 'x' : b.id < A ? 'y' : 'a', mine: heldMap.has(b.id) }));
    addBars.key = `${A}:${bins.length}:${posSeq}`;
  }
  addSlider.set({ min: A - dom, max: A + dom, lo, hi, active: A, bars: addBars });
  // min and max
  for (const [sel, id, ps] of [['#mm-min', lo, '#mm-min-p'], ['#mm-max', hi, '#mm-max-p']]) {
    if (force || document.activeElement !== $(sel)) $(sel).value = fmtPrice(pY(id));
    const side = id < A ? `${A - id} bin${A - id === 1 ? '' : 's'} below` : id > A ? `${id - A} bin${id - A === 1 ? '' : 's'} above` : 'the active bin';
    $(ps).textContent = `${signed((pY(id) / pY(A) - 1) * 100)}, ${side}`;
  }
  const width = hi - lo + 1;
  $('#rg-l').textContent = thin ? 'Too little to fill this range: add more or narrow it'
    : typed && d.ids.length < width ? `${d.ids.length} of ${width} bins get liquidity` : `${width} bin${width === 1 ? '' : 's'}`;
  $('#st-note').textContent = SHAPES[strategy];
  $('#ad-sum').textContent = !two ? `Single token: the pool price is ${onlyX ? 'below' : 'above'} this range, so it holds ${sym(onlyX ? X : Y)} only. Out of range earns nothing until the price reaches it.`
    : typed && (ax === 0n || ay === 0n) ? `${sym(ax > 0n ? X : Y)} only: the bins on the ${ax > 0n ? 'lower' : 'upper'} side of the price get nothing.` : '';
  $('#add-btn').textContent = me() ? 'Add liquidity' : 'Connect wallet';
  drawChart();
}
async function addLiquidity() {
  const btn = $('#add-btn');
  try {
    if (!me() && !(await connectWallet())) return;
    const ax = parse($('#ax').value, X.d) ?? 0n, ay = parse($('#ay').value, Y.d) ?? 0n;
    if (ax === 0n && ay === 0n) return st('#add-st', `Type an amount of ${esc(sym(X))}, ${esc(sym(Y))} or both`, 'err');
    btn.disabled = true;
    await balances();
    if (ax > bal.x || ay > bal.y) return st('#add-st', 'That is more than your balance', 'err');
    const A = P.activeId;
    let d;
    try { d = buildDistribution({ strategy, activeId: A, minId: A + add.lo, maxId: A + add.hi, amountX: ax, amountY: ay }); } catch { return st('#add-st', 'That amount is too small to spread over this range. Add more or narrow the range.', 'err'); }
    btn.disabled = true;
    const params = liquidityParameters({ tokenX: X.a, tokenY: Y.a, binStep: P.binStep, amountX: ax, amountY: ay, distribution: d, to: me(), deadline: deadline(), slippageBps: slip });
    const native = isNative(X) ? ax : isNative(Y) ? ay : 0n;
    if (!isNative(X) && ax > 0n) { st('#add-st', `Approve ${esc(sym(X))} in your wallet`); await approve(X, D.router, ax); }
    if (!isNative(Y) && ay > 0n) { st('#add-st', `Approve ${esc(sym(Y))} in your wallet`); await approve(Y, D.router, ay); }
    st('#add-st', 'Confirm the deposit in your wallet');
    const r = await send(D.router, 'LBRouter', native > 0n || isNative(X) || isNative(Y) ? 'addLiquidityNATIVE' : 'addLiquidity', [params], native, (s) => { if (s === 'mining') st('#add-st', 'Adding liquidity...'); });
    if (!r.ok) throw new Error('the deposit reverted');
    st('#add-st', `Added. Your liquidity is in ${d.ids.length} bins, ${txLink(r.hash)}.`, 'ok');
    toast('Liquidity added');
    $('#ax').value = ''; $('#ay').value = ''; add.driver = null;
    await refresh();
  } catch (e) { st('#add-st', esc(why(e)), 'err'); } finally { btn.disabled = false; }
}

// ---------------------------------------------------------------- withdraw: all or part of the wallet's bins
function setupWithdraw() {
  $('#wd-x-l').textContent = `${sym(X)} only`; $('#wd-y-l').textContent = `${sym(Y)} only`;
  $$('[data-side]').forEach((b) => b.addEventListener('click', () => {
    wd.side = b.dataset.side;
    $$('[data-side]').forEach((x) => x.setAttribute('aria-checked', String(x === b)));
    wdPreview();
  }));
  $$('.pt-pct4 button').forEach((b) => b.addEventListener('click', () => {
    wd.pct = Number(b.dataset.v);
    $$('.pt-pct4 button').forEach((x) => x.setAttribute('aria-checked', String(x === b)));
    wdPreview();
  }));
  wdSlider = new RangeSlider($('#wd-range'), {
    names: ['Lowest bin to withdraw', 'Highest bin to withdraw'],
    text: (id) => `${fmtPrice(pY(id))} ${unit()}`,
    onInput: (lo, hi) => { wd.lo = lo; wd.hi = hi; wd.touched = true; wdPreview(); },
  });
  $('#wd-btn').addEventListener('click', withdraw);
}
function emptyBox(el, title, text, btn) {
  el.innerHTML = `<div class="pt-empty-in"><svg viewBox="0 0 48 32" width="48" height="32" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="1.4"><rect x="3" y="18" width="7" height="11" rx="2"/><rect x="13" y="10" width="7" height="19" rx="2"/><rect x="23" y="4" width="7" height="25" rx="2"/><rect x="33" y="12" width="7" height="17" rx="2"/></g></svg><b>${esc(title)}</b>${text ? `<span>${text}</span>` : ''}${btn ? `<button type="button" class="btn btn-ghost btn-sm" data-go="${btn[0]}">${esc(btn[1])}</button>` : ''}</div>`;
  el.querySelector('[data-go]')?.addEventListener('click', async (e) => {
    const go = e.currentTarget.dataset.go;
    if (go === 'connect') await connectWallet(); else showPanel(go);
  });
}
function selection() {
  return withdrawSelection({ bins: held, activeId: P.activeId, minId: wd.lo, maxId: wd.hi, side: wd.side, percent: wd.pct });
}
function wdPreview() {
  if (!P || !$('#wd-dots')) return;
  const box = $('#wd-empty'), main = $('#wd-main');
  if (!me() || !held.length) {
    box.hidden = false; main.hidden = true;
    if (!me()) emptyBox(box, 'Connect a wallet', 'Your bins in this pool show here, ready to withdraw all or part of them.', ['connect', 'Connect wallet']);
    else if (posBusy) box.innerHTML = '<div class="pt-empty-in"><span class="skel"></span><span>Reading your bins...</span></div>';
    else if (posErr) emptyBox(box, 'Could not read your bins', esc(why(posErr)));
    else emptyBox(box, 'No liquidity positions', 'Nothing to withdraw in this pool yet.', ['add', 'Add liquidity']);
    return;
  }
  box.hidden = true; main.hidden = false;
  const A = P.activeId, hlo = held[0].id, hhi = held[held.length - 1].id;
  let wlo = hlo, whi = hhi;
  if (A >= hlo - 8 && A <= hhi + 8) { wlo = Math.min(wlo, A); whi = Math.max(whi, A); }
  const sel = selection(), pick = new Map(sel.bins.map((b) => [b.id, b]));
  const cols = [], bars = [];
  for (let id = wlo; id <= whi; id++) {
    const h = heldMap.get(id), parts = {};
    if (h) {
      const full = { x: toNum(h.amountX, X.d) * pY(id), y: toNum(h.amountY, Y.d) }, s = pick.get(id);
      if (s) {
        const out = { x: toNum(s.amountX, X.d) * pY(id), y: toNum(s.amountY, Y.d) };
        parts.dim = { x: Math.max(0, full.x - out.x), y: Math.max(0, full.y - out.y) };
        parts.fill = out;
      } else parts.outline = full;
      bars.push({ id, v: full.x + full.y, side: id > A ? 'x' : id < A ? 'y' : 'a' });
    }
    cols.push({ id, parts });
  }
  const g = dotGrid($('#wd-dots'), { cols, mode: 'stack', active: A });
  $('#wd-dots-f').innerHTML = `<span class="lg x"><i></i>${esc(sym(X))} out</span><span class="lg y"><i></i>${esc(sym(Y))} out</span><span class="lg d"><i></i>Stays</span><span class="lg o"><i></i>Not selected</span>`
    + (g.perCol > 1 ? `<span class="pt-dots-n">1 column = ${g.perCol} bins</span>` : '');
  wdSlider.set({ min: wlo, max: whi, lo: Math.max(wlo, wd.lo), hi: Math.min(whi, wd.hi), active: A, bars });
  $('#wd-l').textContent = `${held.length} bin${held.length === 1 ? '' : 's'}, ${fmtPrice(pY(hlo))} to ${fmtPrice(pY(hhi))}`;
  $('#wd-pct-l').textContent = `${wd.pct}% of the selected bins`;
  const minX = withSlippage(sel.expectedX, slip), minY = withSlippage(sel.expectedY, slip);
  const none = !sel.ids.length;
  $('#wd-sum').innerHTML = none
    ? `<div><span>${wd.side === 'both' ? 'No bins of yours in this range' : `None of your bins in this range hold only ${esc(sym(wd.side === 'x' ? X : Y))}`}</span></div>`
    : `<div><span>Bins</span><b>${sel.ids.length} of ${held.length}, ${fmtPrice(pY(sel.ids[0]))} to ${fmtPrice(pY(sel.ids[sel.ids.length - 1]))}</b></div>`
      + `<div><span>You get ${esc(sym(X))}</span><b>${fmt(sel.expectedX, X.d)}</b></div>`
      + `<div><span>You get ${esc(sym(Y))}</span><b>${fmt(sel.expectedY, Y.d)}</b></div>`
      + `<div class="pt-min"><span>Minimum at ${slip / 100}% slippage</span><b>${[[minX, X], [minY, Y]].filter(([v]) => v > 0n).map(([v, t]) => `${fmt(v, t.d)} ${esc(sym(t))}`).join(', ') || '0'}</b></div>`
      + (sel.skipped.length ? `<div><span>${sel.skipped.length} bin${sel.skipped.length === 1 ? ' is' : 's are'} too small to split at ${wd.pct}% and stay as they are</span></div>` : '');
  $('#wd-btn').disabled = none;
  $('#wd-btn').textContent = none ? 'Nothing selected' : wd.pct === 100 && sel.ids.length === held.length ? 'Withdraw everything' : `Withdraw ${wd.pct}% of ${sel.ids.length} bin${sel.ids.length === 1 ? '' : 's'}`;
  if (tab === 'wd') drawChart();
}
async function withdraw() {
  const btn = $('#wd-btn');
  try {
    if (!me() && !(await connectWallet())) return;
    btn.disabled = true;
    // read the bins and the active bin again so the minimums match the pool right now
    const r = await read(D.lens, 'PalantiusLens', 'getUserBinsAround', [P.pair, me(), 500, 500]);
    P.activeId = Number(r.activeId);
    held = r.bins.filter((b) => BigInt(b.balance) > 0n).map((b) => ({ ...b, id: Number(b.id) }));
    heldMap = new Map(held.map((b) => [b.id, b]));
    const sel = selection();
    if (!sel.ids.length) { wdPreview(); return st('#wd-st', 'Nothing to withdraw in the selected bins', 'err'); }
    const call = removeLiquidityCall({ tokenX: X.a, tokenY: Y.a, binStep: P.binStep, wnative: WNATIVE, ...sel, slippageBps: slip, to: me(), deadline: deadline() });
    if (!(await read(P.pair, 'LBPair', 'isApprovedForAll', [me(), D.router]))) {
      st('#wd-st', 'Let the router move your pool shares: confirm in your wallet');
      const a = await send(P.pair, 'LBPair', 'approveForAll', [D.router, true]);
      if (!a.ok) throw new Error('the approval failed');
    }
    st('#wd-st', 'Confirm the withdrawal in your wallet');
    const t = await send(D.router, 'LBRouter', call.name, call.args, 0n, (s) => { if (s === 'mining') st('#wd-st', 'Withdrawing...'); });
    if (!t.ok) throw new Error('the withdrawal reverted');
    st('#wd-st', `Withdrew ${wd.pct}% of ${sel.ids.length} bin${sel.ids.length === 1 ? '' : 's'}, ${txLink(t.hash)}.`, 'ok');
    toast('Liquidity withdrawn');
    wd.touched = false;
    await refresh();
  } catch (e) { st('#wd-st', esc(why(e)), 'err'); } finally { btn.disabled = false; wdPreview(); }
}

// ---------------------------------------------------------------- positions and history (center, under the chart)
function runs() {
  const out = [];
  for (const b of held) {
    const last = out[out.length - 1];
    if (last && b.id === last.hi + 1) { last.hi = b.id; last.bins.push(b); } else out.push({ lo: b.id, hi: b.id, bins: [b] });
  }
  return out;
}
function positions() {
  const el = $('#pt-pos-b');
  if (!el) return;
  $('#pt-t-pos').textContent = held.length ? `Positions (${runs().length})` : 'Positions';
  if (!me()) return emptyBox(el, 'No liquidity positions', 'Connect a wallet to see your positions in this pool.', ['connect', 'Connect wallet']);
  if (posBusy && !held.length) { el.innerHTML = '<div class="pt-empty-in"><span class="skel"></span><span>Reading your bins...</span></div>'; return; }
  if (posErr) return emptyBox(el, 'Could not read your positions', esc(why(posErr)));
  if (!held.length) return emptyBox(el, 'No liquidity positions', 'Add liquidity to open one in this pool.', ['add', 'Add liquidity']);
  const A = P.activeId, list = runs();
  el.innerHTML = '<div class="pt-tbl"><div class="pt-row th"><span>Price range</span><span>Liquidity</span><span>Status</span><span></span></div>'
    + list.map((r, i) => {
      const sx = r.bins.reduce((s, b) => s + BigInt(b.amountX), 0n), sy = r.bins.reduce((s, b) => s + BigInt(b.amountY), 0n);
      const inRange = A >= r.lo && A <= r.hi;
      return `<div class="pt-row"><span class="pt-pr"><b>${fmtPrice(pY(r.lo))} to ${fmtPrice(pY(r.hi))}</b><small>${esc(unit())}, ${r.bins.length} bin${r.bins.length === 1 ? '' : 's'}</small></span>`
        + `<span class="pt-pl"><span>${tk(X, 16)}<b>${fmt(sx, X.d)}</b></span><span>${tk(Y, 16)}<b>${fmt(sy, Y.d)}</b></span></span>`
        + `<span>${inRange ? '<span class="pt-st in">In range</span>' : '<span class="pt-st out" title="Out of range earns nothing">Out of range</span><small class="pt-st-n">earns nothing</small>'}</span>`
        + `<span class="pt-ra"><button type="button" class="pt-wbtn" data-run="${i}">Withdraw</button></span></div>`;
    }).join('') + '</div>';
  $$('[data-run]', el).forEach((b) => b.addEventListener('click', () => {
    const r = list[Number(b.dataset.run)];
    wd.lo = r.lo; wd.hi = r.hi; wd.side = 'both'; wd.touched = true;
    $$('[data-side]').forEach((x) => x.setAttribute('aria-checked', String(x.dataset.side === 'both')));
    showPanel('wd');
  }));
}
// eth_getLogs in spans the node accepts (under 10,000,000 blocks), halving a span that returns too many logs
async function getLogs(filter, from, to, depth = 0) {
  if (to < from) return [];
  const MAX = 9_900_000;
  if (to - from + 1 > MAX) {
    const out = [];
    for (let a = from; a <= to; a += MAX) out.push(...(await getLogs(filter, a, Math.min(to, a + MAX - 1), depth)));
    return out;
  }
  const hex = (n) => '0x' + n.toString(16);
  try {
    return await request({ method: 'eth_getLogs', params: [{ ...filter, fromBlock: hex(from), toBlock: hex(to) }] });
  } catch (e) {
    if (depth > 12 || to === from || !/exceed|too many|limit|narrow|range|response size/i.test(e.message || '')) throw e;
    const mid = Math.floor((from + to) / 2);
    return [...(await getLogs(filter, from, mid, depth + 1)), ...(await getLogs(filter, mid + 1, to, depth + 1))];
  }
}
// timestamps: the node's blockTimestamp on each log when it sends one (some nodes send 0), else read from up to 12
// blocks spread over the logs and interpolated between them and the latest block
async function stamp(logs, latest) {
  const own = logs.map((l) => Number(l.blockTimestamp || 0));
  const need = [...new Set(logs.filter((l, i) => !(own[i] > 0)).map((l) => Number(l.blockNumber)))].sort((a, b) => a - b);
  if (!need.length) return own;
  const pick = need.length <= 12 ? need : [...new Set(Array.from({ length: 12 }, (_, k) => need[Math.round((k * (need.length - 1)) / 11)]))];
  const read1 = (n) => request({ method: 'eth_getBlockByNumber', params: ['0x' + n.toString(16), false] }).then((b) => (b ? [n, Number(b.timestamp)] : null)).catch(() => null);
  const anchors = [...(await Promise.all(pick.map(read1))).filter(Boolean), [latest.n, latest.t]].sort((a, b) => a[0] - b[0]);
  const at = (n) => {
    let k = anchors.findIndex(([m]) => m >= n);
    if (k === -1) return latest.t - (latest.n - n) / BLOCKS_PER_SEC;
    if (anchors[k][0] === n) return anchors[k][1];
    if (k === 0) return anchors[0][1] - (anchors[0][0] - n) / BLOCKS_PER_SEC;
    const [n0, t0] = anchors[k - 1], [n1, t1] = anchors[k];
    return t0 + ((t1 - t0) * (n - n0)) / (n1 - n0);
  };
  return logs.map((l, i) => (own[i] > 0 ? own[i] : at(Number(l.blockNumber))));
}
async function head0() {
  const b = await request({ method: 'eth_getBlockByNumber', params: ['latest', false] });
  return { n: Number(b.number), t: Number(b.timestamp) };
}
let histSeq = 0;
async function history() {
  const el = $('#pt-hist-b');
  if (!el || ptab !== 'hist') return;
  const a = me(), seq = ++histSeq;
  if (!a) return emptyBox(el, 'No history yet', 'Connect a wallet to see your deposits and withdrawals in this pool.', ['connect', 'Connect wallet']);
  el.innerHTML = '<div class="pt-empty-in"><span class="skel"></span></div>';
  try {
    const latest = await head0();
    const from = Math.max(Number(D.startBlock) || 0, latest.n - WINDOWS['30d'] * BLOCKS_PER_SEC);
    const user = '0x' + a.slice(2).toLowerCase().padStart(64, '0');
    const [deps, burns] = await Promise.all([
      getLogs({ address: P.pair, topics: [DEPOSIT.topic, null, user] }, from, latest.n),
      getLogs({ address: P.pair, topics: [BATCH.topic, null, user, ZERO_TOPIC] }, from, latest.n),
    ]);
    // a withdrawal is the pair's WithdrawnFromBins in the transaction that burned this wallet's shares
    const wds = [];
    for (const b of burns.slice(-25)) {
      const logs = await getLogs({ address: P.pair, topics: [WITHDRAW.topic] }, Number(b.blockNumber), Number(b.blockNumber));
      wds.push(...logs.filter((l) => l.transactionHash === b.transactionHash));
    }
    const rows = [...deps.map((l) => ({ l, kind: 'add', e: decodeLog(DEPOSIT, l) })), ...wds.map((l) => ({ l, kind: 'wd', e: decodeLog(WITHDRAW, l) }))]
      .sort((p, q) => Number(q.l.blockNumber) - Number(p.l.blockNumber) || Number(q.l.logIndex) - Number(p.l.logIndex)).slice(0, 25);
    const times = await stamp(rows.map((r) => r.l), latest);
    if (seq !== histSeq) return;
    if (!rows.length) return emptyBox(el, 'No history yet', 'Your deposits and withdrawals in this pool show here, read from its events on Robinhood Chain.');
    el.innerHTML = '<p class="pt-hist-n">Your deposits and withdrawals in this pool, read from its events on Robinhood Chain.</p><div class="pt-tbl pt-hist">'
      + '<div class="pt-row th"><span>Action</span><span>Amounts</span><span>Bins</span><span>When</span></div>'
      + rows.map((r, i) => {
        let x = 0n, y = 0n;
        for (const p of r.e.amounts) { const u = unpackAmounts(p); x += u.x; y += u.y; }
        const ids = r.e.ids.map(Number);
        return `<div class="pt-row"><span><span class="pt-hk ${r.kind}">${r.kind === 'add' ? 'Added' : 'Withdrew'}</span></span>`
          + `<span class="pt-pl"><span>${tk(X, 16)}<b>${fmt(x, X.d)}</b></span><span>${tk(Y, 16)}<b>${fmt(y, Y.d)}</b></span></span>`
          + `<span class="pt-pr"><b>${ids.length}</b><small>${fmtPrice(pY(Math.min(...ids)))} to ${fmtPrice(pY(Math.max(...ids)))}</small></span>`
          + `<span class="pt-pr"><b>${ago(times[i])}</b><small>${txLink(r.l.transactionHash, 'Transaction')}</small></span></div>`;
      }).join('') + '</div>';
  } catch (e) {
    if (seq === histSeq) emptyBox(el, 'History could not be read right now', esc(why(e)));
  }
}

// ---------------------------------------------------------------- the price chart (center)
function setupChart() {
  $('#pc-sub').textContent = unit();
  $$('[data-tf]').forEach((b) => b.addEventListener('click', () => {
    tf = b.dataset.tf;
    $$('[data-tf]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
    drawChart();
  }));
  $('#pc-add').addEventListener('click', () => { showPanel('add'); setTimeout(() => $('#ax').focus({ preventScroll: true }), 350); });
}
async function loadSwaps() {
  try {
    const latest = await head0();
    const from = Math.max(Number(D.startBlock) || 0, latest.n - WINDOWS['30d'] * BLOCKS_PER_SEC);
    const logs = await getLogs({ address: P.pair, topics: [SWAP.topic] }, from, latest.n);
    logs.sort((a, b) => Number(a.blockNumber) - Number(b.blockNumber) || Number(a.logIndex) - Number(b.logIndex));
    const times = await stamp(logs, latest);
    swaps = { now: latest.t, points: logs.map((l, i) => { const id = Number(decodeLog(SWAP, l).id); return { t: times[i], p: pY(id), tx: l.transactionHash }; }) };
  } catch (e) { swaps = { error: e }; }
  drawChart();
}
function drawChart() {
  const el = $('#pc-plot');
  if (!el || !P) return;
  const now = swaps?.now || Math.floor(Date.now() / 1000), from = now - WINDOWS[tf];
  const A = P.activeId, bands = [];
  if (held.length) bands.push({ kind: 'held', lo: pY(held[0].id), hi: pY(held[held.length - 1].id) });
  const showWd = tab === 'wd' && held.length;
  bands.push(showWd ? { kind: 'new', lo: pY(Math.max(wd.lo, held[0].id)), hi: pY(Math.min(wd.hi, held[held.length - 1].id)) } : { kind: 'new', lo: pY(A + add.lo), hi: pY(A + add.hi) });
  $('#pc-band-l').textContent = showWd ? 'Withdraw range' : 'New range';
  $('#pc-held-k').hidden = !held.length;
  const points = swaps?.points || [];
  priceChart(el, { points, from, to: now, now: P.price, bands, fmt: fmtPrice });
  const n = new Set(points.filter((q) => q.t >= from).map((q) => q.tx)).size;
  const first = points.find((q) => q.t >= from), since = first && first === points[0]; // the window opens before the first swap read
  const when = (t) => `${new Date(t * 1000).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'UTC' })} UTC`;
  $('#pc-note').textContent = !swaps ? 'Reading swaps...' : swaps.error ? 'Swap history could not be read right now: the line is the pool price now'
    : !n ? 'No swaps in this window: the line is the pool price now'
    : since ? `${n} swap${n === 1 ? '' : 's'} since ${when(first.t)}, the first one read` : `${n} swap${n === 1 ? '' : 's'} in this window`;
}

// ---------------------------------------------------------------- swap through this pool
const tin = () => (dirXY ? X : Y), tout = () => (dirXY ? Y : X);
function swapLabels() {
  $('#si-t').innerHTML = tk(tin()); $('#so-t').innerHTML = tk(tout());
  const b = (t, v) => (me() ? `Balance ${fmt(v, t.d)}` : 'No wallet connected');
  $('#si-bal').textContent = b(tin(), dirXY ? bal.x : bal.y);
  $('#so-bal').textContent = b(tout(), dirXY ? bal.y : bal.x);
  $('#sw-btn').textContent = me() ? 'Swap' : 'Connect wallet';
}
function setupSwap() {
  swapLabels();
  let tq;
  $('#si').addEventListener('input', () => { clearTimeout(tq); tq = setTimeout(quote, 250); });
  $('#flip').addEventListener('click', () => { dirXY = !dirXY; $('#si').value = ''; $('#so').value = ''; $('#sw-q').hidden = true; Q = null; st('#sw-st', ''); swapLabels(); });
  $$('.pt-pcts[data-for=si] button').forEach((b) => b.addEventListener('click', () => {
    const t = tin(), v0 = dirXY ? bal.x : bal.y, v = isNative(t) && v0 > GAS_KEEP ? v0 - GAS_KEEP : v0;
    $('#si').value = amtText((v * BigInt(b.dataset.p)) / 100n, t);
    quote();
  }));
  $('#sw-btn').addEventListener('click', swap);
}
let Q = null;
async function quote() {
  Q = null; $('#so').value = ''; $('#sw-q').hidden = true; st('#sw-st', '');
  const t = tin(), s = $('#si').value.trim(), amt = parse(s, t.d);
  $('#si-note').textContent = s && amt === null ? 'Not a valid amount' : amt && me() && amt > (dirXY ? bal.x : bal.y) ? 'More than your balance' : '';
  if (!amt) return;
  try {
    const r = await read(P.pair, 'LBPair', 'getSwapOut', [amt, dirXY]);
    const out = BigInt(r.amountOut), left = BigInt(r.amountInLeft), fee = BigInt(r.fee);
    const ti = toNum(amt - left, t.d), to = toNum(out, tout().d), spot = dirXY ? toNum(amt - left - fee, t.d) * P.price : toNum(amt - left - fee, t.d) / P.price;
    Q = { amt, out, min: withSlippage(out, slip) };
    $('#so').value = fmt(out, tout().d, 6).replace(/,/g, '');
    $('#q-rate').textContent = `1 ${sym(t)} = ${fmtPrice(to / ti)} ${sym(tout())}`;
    $('#q-fee').textContent = `${fmt(fee, t.d, 6)} ${sym(t)}`;
    const imp = spot > 0 ? Math.max(0, 1 - to / spot) * 100 : 0;
    $('#q-imp').textContent = imp < 0.01 ? '<0.01%' : `${imp.toFixed(2)}%`;
    $('#q-min').textContent = `${fmt(Q.min, tout().d, 6)} ${sym(tout())}`;
    $('#sw-q').hidden = false;
    if (left > 0n) st('#sw-st', `This pool can only fill ${fmt(amt - left, t.d)} ${esc(sym(t))} of it right now`, 'err');
  } catch (e) { st('#sw-st', esc(why(e)), 'err'); }
}
async function swap() {
  const btn = $('#sw-btn');
  try {
    if (!me() && !(await connectWallet())) return;
    if (!Q) await quote();
    if (!Q) return st('#sw-st', 'Type an amount to swap', 'err');
    btn.disabled = true;
    await balances();
    const t = tin(), o = tout(), have = dirXY ? bal.x : bal.y;
    if (Q.amt > have) return st('#sw-st', 'That is more than your balance', 'err');
    btn.disabled = true;
    const path = swapPath([t.a, o.a], [P.binStep]);
    let r;
    if (isNative(t)) {
      st('#sw-st', 'Confirm the swap in your wallet');
      r = await send(D.router, 'LBRouter', 'swapExactNATIVEForTokens', [Q.min, path, me(), deadline()], Q.amt);
    } else {
      st('#sw-st', `Approve ${esc(sym(t))} in your wallet`); await approve(t, D.router, Q.amt);
      st('#sw-st', 'Confirm the swap in your wallet');
      r = await send(D.router, 'LBRouter', isNative(o) ? 'swapExactTokensForNATIVE' : 'swapExactTokensForTokens', [Q.amt, Q.min, path, me(), deadline()]);
    }
    if (!r.ok) throw new Error('the swap reverted');
    st('#sw-st', `Swapped, ${txLink(r.hash)}.`, 'ok');
    toast('Swap done');
    $('#si').value = ''; $('#so').value = ''; $('#sw-q').hidden = true; Q = null;
    await refresh();
  } catch (e) { st('#sw-st', esc(why(e)), 'err'); } finally { btn.disabled = false; }
}

async function refresh() {
  P = view(await pair(addr));
  head();
  await loadBins();
  await Promise.all([balances(), position()]);
  addPreview(); loadSwaps(); history();
}
