// Terminal (/terminal): one market at a time, live. Prices, candles and trades come from the swaps of the pools that
// price each token on Robinhood Chain (js/market.js); the pool column from Palantius's own contracts (js/chain.js).
// ?t=NVDA picks the market. Stars, candle size, studies and alerts are remembered in this browser.
import { toast } from './shell.js';
import { $, $$, esc, tokImg, short } from './util.js';
import { SITE } from './config.js';
import { overview, candles, trades, launches, tok, px, big, chg, spark, qty, clock, every, tapeRows, launchRows, LAUNCH_HEAD } from './market.js';
import { candleChart, STUDY } from './candles.js';
import { live, pairs, view, sym, pct, presetFee, isNative, fmtPrice } from './chain.js';

const store = { get: (k, d) => { try { return JSON.parse(localStorage.getItem('pal.t.' + k)) ?? d; } catch { return d; } }, set: (k, v) => { try { localStorage.setItem('pal.t.' + k, JSON.stringify(v)); } catch { /* private mode */ } } };
let O = null, a = null, tf = [1, 5, 15, 60, 240].includes(store.get('tf', 5)) ? store.get('tf', 5) : 5, sort = 'vol', q = '', feed = 'tape', shape = 'spot';
let fav = new Set(store.get('fav', [])), alerts = store.get('alerts', []), studies = store.get('studies', { ema20: true }), P = null, seen = null, asked = 0;
const T = () => O?.tokens.find((t) => t.a === a) || null;
const set = (id, h) => { const e = $('#' + id); if (e && e.innerHTML !== h) e.innerHTML = h; };

// ---------------------------------------------------------------- the chart
const chart = candleChart($('#t-plot'), {
  onRead: (c, { study }) => { if (!c) return; const d = (c[4] / c[1] - 1) * 100; set('t-read', `<span>O <b>${px(c[1])}</b></span><span>H <b>${px(c[2])}</b></span><span>L <b>${px(c[3])}</b></span><span>C <b>${px(c[4])}</b></span>${chg(d)}<span>Vol <b>${big(c[5])}</b></span>${Object.entries(study).map(([k, v]) => `<span class="st-k"><i style="background:${STUDY[k].c}"></i>${STUDY[k].label.replace(' 20, 2', '')} <b>${px(v)}</b></span>`).join('')}`); },
  onPick: (p) => addAlert(p),
});
$('#t-stu').innerHTML = Object.entries(STUDY).map(([k, s]) => `<button type="button" data-st="${k}" aria-pressed="${!!studies[k]}"><i style="background:${s.c}"></i>${s.label.replace(' 20, 2', '')}</button>`).join('');
chart.studies(studies);
async function loadCandles(reset) {
  const my = ++asked, who = a, r = await candles(who, tf).catch((e) => { if (reset) note('The candles could not be read just now. Trying again.'); throw e; });
  if (my !== asked || who !== a) return; // the market changed meanwhile
  $('#t-cp').classList.remove('wait'); chart.set(r.candles, tf, { reset });
  const hrs = r.from ? (Date.now() / 1000 - r.from) / 3600 : 0;
  note(r.candles.length ? `Every candle is built from on-chain swaps, in dollars. History so far: ${hrs >= 48 ? Math.round(hrs / 24) + ' days' : Math.max(1, Math.round(hrs)) + ' hours'}${r.ready ? '' : ', still filling in'}. Alt-click the chart to set an alert.` : 'No swaps in this market in the last days, so there is nothing to draw.');
  if (!$('#t-table').hidden) table();
}
const note = (s) => { $('#t-note').textContent = s; };
function table() { set('t-table', `<table><thead><tr><th scope="col">Time</th><th scope="col">Open</th><th scope="col">High</th><th scope="col">Low</th><th scope="col">Close</th><th scope="col">Volume</th><th scope="col">Trades</th></tr></thead><tbody>${chart.rows().slice(-120).reverse().map((c) => `<tr><td>${new Date(c[0] * 1000).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</td>${c.slice(1, 5).map((v) => `<td>${px(v)}</td>`).join('')}<td>${big(c[5])}</td><td>${c[6]}</td></tr>`).join('')}</tbody></table>`); }

// ---------------------------------------------------------------- the market list
function listed() {
  const s = q.toLowerCase(), L = (O?.tokens || []).filter((t) => t.p != null && (!s || t.s.toLowerCase().includes(s) || tok(t.a, t.s).n.toLowerCase().includes(s)) && (sort !== 'fav' || fav.has(t.a)));
  return L.sort(sort === 'up' ? (x, y) => y.d1 - x.d1 : sort === 'dn' ? (x, y) => x.d1 - y.d1 : (x, y) => y.vol - x.vol);
}
function paintList() {
  const L = listed(), box = $('#t-rows');
  if (!L.length) { set('t-rows', `<div class="mkt-wait">${!O ? 'Reading the markets...' : sort === 'fav' && !q ? 'No starred markets. Press S to star the one on screen.' : 'No market matches'}</div>`); return; }
  set('t-rows', L.map((t) => { const k = tok(t.a, t.s); return `<button type="button" class="mkt-row" data-a="${t.a}"${t.a === a ? ' aria-current="true"' : ''}>${tokImg(k, 26)}<span class="n"><b>${esc(t.s)}${fav.has(t.a) ? '<i class="star" aria-label="starred">★</i>' : ''}</b><small>${big(t.vol)}</small></span>${spark(t.spark, 58, 22)}<span class="p"><b>${px(t.p)}</b>${chg(t.d1)}</span></button>`; }).join(''));
  return box;
}
function paintBar() {
  const t = T(); if (!t) return; const k = tok(t.a, t.s);
  set('t-logo', tokImg(k, 38)); set('t-sym', `${esc(t.s)}<span class="q">/ USD</span>`); set('t-name', esc(k.n));
  const el = $('#t-px'), old = Number(el.dataset.v || 0); if (old !== t.p) { el.dataset.v = t.p; el.textContent = px(t.p); if (old && el.dataset.a === a) { el.classList.remove('tick-up', 'tick-dn'); void el.offsetWidth; el.classList.add(t.p > old ? 'tick-up' : 'tick-dn'); } el.dataset.a = a; }
  set('t-chg', chg(t.d1)); set('t-h1', chg(t.h1)); set('t-hi', px(t.hi)); set('t-lo', px(t.lo)); set('t-vol', big(t.vol)); set('t-n', t.n.toLocaleString('en-US'));
  document.title = `${t.s} ${px(t.p)} | Palantius Terminal`;
}

// ---------------------------------------------------------------- Palantius's own pool of this market
const mine = () => (P || []).filter((v) => (v.x.a.toLowerCase() === a || (isNative(v.x) && T()?.s === 'ETH')) && v.y.s === 'USDG').sort((x, y) => y.tvlY - x.tvlY)[0] || null;
function paintPool() {
  const v = mine(), t = T();
  if (!P) return;
  if (!v) { set('t-pool', '<p class="mkt-p">No Palantius pool for this market yet.</p><a class="btn btn-fire mkt-go" href="/create">Deploy one</a>'); chart.lines(alertLines()); ladder(); return; }
  const gap = t?.p ? (v.price / t.p - 1) * 100 : null, has = v.reserveX > 0n || v.reserveY > 0n;
  set('t-pool', `<dl class="mkt-dl"><div><dt>Pool price</dt><dd>${px(v.price)}</dd></div><div><dt>Against market</dt><dd>${gap == null ? '-' : `${gap >= 0 ? '+' : '-'}${Math.abs(gap).toFixed(2)}%`}</dd></div><div><dt>Active bin</dt><dd>${Number(v.activeId).toLocaleString('en-US')}</dd></div><div><dt>Bin step</dt><dd>${v.binStep} bps</dd></div><div><dt>Fee now</dt><dd>${pct(v.fees.totalFee)}</dd></div><div><dt>Liquidity</dt><dd>${has ? big(v.tvlY) : 'Empty'}</dd></div></dl>
    ${has ? '' : '<p class="mkt-p">This pool is open and waiting for its first liquidity. Until then its price stays where it was opened.</p>'}
    <div class="mkt-2b"><a class="btn btn-fire" href="/pool/${v.pair}">${has ? 'Trade' : 'Add liquidity'}</a><a class="btn btn-ghost" href="https://robinhoodchain.blockscout.com/address/${v.pair}" target="_blank" rel="noopener">${short(v.pair)}</a></div>`);
  chart.lines([...(has || (gap != null && Math.abs(gap) < 3) ? [{ p: v.price, label: `Palantius pool ${px(v.price)}` }] : []), ...alertLines()]); ladder();
}

// ---------------------------------------------------------------- the ladder planner: plain bin math on the inputs
const readNum = (id) => { const v = Number(String($('#' + id).value).replace(/,/g, '')); return Number.isFinite(v) && v > 0 ? v : 0; };
function ladder() {
  const t = T(), v = mine(); if (!t?.p) return;
  const s = (v ? Number(v.binStep) : 25) / 1e4, usdIn = readNum('l-usd'), r = Math.min(95, readNum('l-rg')) / 100;
  if (!usdIn || !r) { set('l-bins', ''); set('l-out', '<div><dt>Type a deposit and a range</dt><dd></dd></div>'); return; }
  const side = Math.max(1, Math.round(Math.log(1 + r) / Math.log(1 + s))), n = side * 2 + 1, w = [];
  for (let i = -side; i <= side; i++) { const d = Math.abs(i) / side; w.push(shape === 'curve' ? 1 - d * .9 : shape === 'bidask' ? .1 + d * .9 : 1); }
  const sum = w.reduce((x, y) => x + y, 0), top = Math.max(...w), show = Math.min(41, n), bars = [];
  for (let j = 0; j < show; j++) { const i = Math.round((j / (show - 1)) * (n - 1)); bars.push(`<i class="${i < side ? 'y' : i > side ? 'x' : 'c'}" style="height:${((w[i] / top) * 100).toFixed(0)}%"></i>`); }
  const lo = t.p * (1 + s) ** -side, hi = t.p * (1 + s) ** side, fee = v ? Number(v.fees.totalFee) / 1e18 : (presetFee(25) || .25) / 100, atId = (usdIn * w[side]) / sum;
  // holding against providing at each edge: below, everything has become the token; above, everything is dollars
  const half = w.slice(side + 1).reduce((x, y) => x + y, 0) + w[side] / 2; let xAmt = 0, end = 0;
  for (let i = 0; i < n; i++) { const p = t.p * (1 + s) ** (i - side), u = (usdIn * w[i]) / sum; if (i > side) xAmt += u / t.p; else if (i === side) xAmt += u / 2 / t.p; end += i > side ? (u / t.p) * p : i === side ? u : u; }
  const cash = usdIn - xAmt * t.p, holdUp = cash + xAmt * hi;
  set('l-bins', `<div class="b">${bars.join('')}</div><div class="x"><span>${px(lo)}</span><span>${px(t.p)}</span><span>${px(hi)}</span></div><p class="lg"><span><i class="y"></i>USDG below</span><span><i class="x"></i>${esc(t.s)} above</span></p>`);
  set('l-out', `<div><dt>Bins</dt><dd>${n} at ${(s * 1e4).toFixed(0)} bps</dd></div><div><dt>In the active bin</dt><dd>${big(atId)}</dd></div><div><dt>Split</dt><dd>${((1 - half / sum) * 100).toFixed(0)}% USDG, ${((half / sum) * 100).toFixed(0)}% ${esc(t.s)}</dd></div><div><dt>Fee per $1,000 swapped</dt><dd>${big(1000 * fee * .95)}</dd></div><div><dt>At the top edge, against holding</dt><dd>${(((end / holdUp) - 1) * 100).toFixed(2)}%</dd></div>`);
}

// ---------------------------------------------------------------- alerts, in this browser
const alertLines = () => alerts.filter((x) => x.a === a).map((x) => ({ p: x.p, label: `Alert ${px(x.p)}` }));
function addAlert(p) {
  const t = T(); if (!t?.p || !(p > 0)) { toast('Type a price first'); return; }
  if (alerts.length >= 30) { toast('That is the most this browser keeps. Remove one first.'); return; }
  alerts.push({ a, s: t.s, p: Number(p.toPrecision(7)), up: p > t.p }); store.set('alerts', alerts); paintAlerts(); paintPool();
  if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission().catch(() => {});
  toast(`Alert set: ${t.s} at ${px(p)}`);
}
function paintAlerts() { set('a-list', alerts.length ? alerts.map((x, i) => `<div class="al"><span><b>${esc(x.s)}</b> ${x.up ? 'rises to' : 'falls to'} ${px(x.p)}</span><button type="button" data-rm="${i}" aria-label="Remove the ${esc(x.s)} alert">Remove</button></div>`).join('') : ''); }
function checkAlerts() {
  const hit = alerts.filter((x) => { const t = O.tokens.find((k) => k.a === x.a); return t?.p && (x.up ? t.p >= x.p : t.p <= x.p); }); if (!hit.length) return;
  alerts = alerts.filter((x) => !hit.includes(x)); store.set('alerts', alerts); paintAlerts(); paintPool();
  for (const x of hit) { const m = `${x.s} ${x.up ? 'rose to' : 'fell to'} ${px(x.p)}`; toast(m, 8000); try { if ('Notification' in window && Notification.permission === 'granted') new Notification('Palantius', { body: m, icon: '/brand/sun-256.webp' }); } catch { /* phones refuse page notifications */ } }
}

// ---------------------------------------------------------------- feeds
async function loadFeed(fresh) {
  const f = feed, who = a, box = $('#t-feed'); if (fresh) { box.scrollTop = 0; seen = null; }
  try {
    if (f === 'launch') {
      const r = await launches(); if (f !== feed) return;
      set('t-feed', `<div class="lt">${LAUNCH_HEAD}${launchRows(r.launches)}</div>` + (r.launches.length ? '' : '<div class="mkt-wait">No launches read yet</div>'));
      $('#t-fnote').textContent = 'New tokens on Pons, read from its contracts. Anyone can launch one: Palantius does not list, check or endorse them.'; return;
    }
    const all = f === 'all', r = await trades(all ? null : who, 60); if (f !== feed || (!all && who !== a)) return;
    set('t-feed', `<div class="tp${all ? ' all' : ''}"><div class="tr th"><span>Time</span><span>Side</span>${all ? '<span>Token</span>' : ''}<span class="r">Price</span><span class="r">Amount</span><span class="r">Value</span></div>${tapeRows(r.trades, all)}</div>` + (r.trades.length ? '' : '<div class="mkt-wait">No trades yet</div>'));
    const top = r.trades[0]?.[5]; if (seen && top && top !== seen) box.querySelector('.tr:not(.th)')?.classList.add('new'); seen = top;
    $('#t-fnote').textContent = 'Swaps in the pools that set each market price on Robinhood Chain. A row opens its transaction.';
  } catch { if (fresh) set('t-feed', '<div class="mkt-wait">The feed could not be read just now. Trying again.</div>'); }
}

// ---------------------------------------------------------------- choosing
function pick(x, push = true) {
  if (!x || x === a) return; a = x; const t = T();
  if (push && t) history.replaceState(null, '', `/terminal?t=${encodeURIComponent(t.s)}`);
  $('#t-cp').classList.add('wait'); chart.lines([]); paintBar(); paintList(); paintPool(); loadCandles(true).catch(() => {}); loadFeed(feed === 'tape'); $('#mkt-list').classList.remove('open');
}
const setTf = (n) => { tf = n; store.set('tf', n); $$('[data-tf]').forEach((b) => b.setAttribute('aria-pressed', String(Number(b.dataset.tf) === n))); if (a) { $('#t-cp').classList.add('wait'); loadCandles(true).catch(() => {}); } };
const star = () => { if (!a) return; fav.has(a) ? fav.delete(a) : fav.add(a); store.set('fav', [...fav]); paintList(); toast(fav.has(a) ? `${T()?.s} starred` : `${T()?.s} unstarred`); };
const expand = () => { const on = document.body.classList.toggle('mkt-max'); $('#t-full').setAttribute('aria-pressed', String(on)); $('#t-full').textContent = on ? 'Shrink' : 'Expand'; };
setTf(tf);
$('#t-tf').addEventListener('click', (e) => { const b = e.target.closest('[data-tf]'); if (b) setTf(Number(b.dataset.tf)); });
$('#t-stu').addEventListener('click', (e) => { const b = e.target.closest('[data-st]'); if (!b) return; studies[b.dataset.st] = !studies[b.dataset.st]; b.setAttribute('aria-pressed', String(studies[b.dataset.st])); store.set('studies', studies); chart.studies(studies); });
$('#t-tab').addEventListener('click', () => { const on = $('#t-table').hidden; $('#t-table').hidden = !on; $('#t-plot').hidden = on; $('#t-tab').setAttribute('aria-pressed', String(on)); if (on) table(); });
$('#t-full').addEventListener('click', expand);
$('#t-rows').addEventListener('click', (e) => pick(e.target.closest('[data-a]')?.dataset.a));
$('#t-q').addEventListener('input', (e) => { q = e.target.value.trim(); paintList(); });
$('#t-q').addEventListener('keydown', (e) => { if (e.key === 'Enter') { pick(listed()[0]?.a); e.target.blur(); } if (e.key === 'Escape') { e.target.value = q = ''; paintList(); e.target.blur(); } });
$$('[data-so]').forEach((b) => b.addEventListener('click', () => { sort = b.dataset.so; $$('[data-so]').forEach((x) => x.setAttribute('aria-pressed', String(x === b))); paintList(); $('#t-rows').scrollTop = 0; }));
$('#t-tabs').addEventListener('click', (e) => { const b = e.target.closest('[data-fd]'); if (!b) return; feed = b.dataset.fd; $$('[data-fd]').forEach((x) => x.setAttribute('aria-selected', String(x === b))); set('t-feed', '<div class="mkt-wait">Reading...</div>'); loadFeed(true); });
$$('[data-sh]').forEach((b) => b.addEventListener('click', () => { shape = b.dataset.sh; $$('[data-sh]').forEach((x) => x.setAttribute('aria-pressed', String(x === b))); ladder(); }));
['l-usd', 'l-rg'].forEach((id) => $('#' + id).addEventListener('input', ladder));
$('#a-form').addEventListener('submit', (e) => { e.preventDefault(); addAlert(readNum('a-px')); $('#a-px').value = ''; });
$('#a-list').addEventListener('click', (e) => { const b = e.target.closest('[data-rm]'); if (b) { alerts.splice(Number(b.dataset.rm), 1); store.set('alerts', alerts); paintAlerts(); paintPool(); } });
$('#t-pick').addEventListener('click', () => { $('#mkt-list').classList.toggle('open'); if (matchMedia('(min-width: 900px)').matches) $('#t-q').focus(); });
document.addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
  const L = listed(), i = L.findIndex((t) => t.a === a), go = (d) => { e.preventDefault(); pick(L[Math.max(0, Math.min(L.length - 1, i + d))]?.a); $('.mkt-row[aria-current]')?.scrollIntoView({ block: 'nearest' }); };
  if (e.key === '/') { e.preventDefault(); $('#mkt-list').classList.add('open'); $('#t-q').focus(); } else if (e.key === 'ArrowDown') go(1); else if (e.key === 'ArrowUp') go(-1);
  else if (/^[1-5]$/.test(e.key)) setTf([1, 5, 15, 60, 240][e.key - 1]); else if (e.key === 'f' || e.key === 'F') expand(); else if (e.key === 's' || e.key === 'S') star(); else if (e.key === 'Escape' && document.body.classList.contains('mkt-max')) expand();
});
void SITE; void fmtPrice; void sym; void qty; void clock;

// ---------------------------------------------------------------- running
paintAlerts();
every(5000, async () => {
  const t0 = performance.now();
  try {
    O = await overview(); const ms = Math.round(performance.now() - t0);
    set('t-st', `<i class="dot"></i>Live, block ${O.block.toLocaleString('en-US')}, ${ms} ms`);
    if (!a) { const want = (new URLSearchParams(location.search).get('t') || 'ETH').toLowerCase(); pick((O.tokens.find((t) => t.s.toLowerCase() === want || t.a === want) || O.tokens[0]).a, false); } else { paintBar(); paintList(); }
    checkAlerts();
  } catch { set('t-st', '<i class="dot off"></i>The market feed is not answering. Trying again.'); if (!O) set('t-rows', '<div class="mkt-wait">The market feed is not answering. Trying again.</div>'); }
});
every(5000, async () => { if (a && !$('#t-cp').classList.contains('wait')) await loadCandles(false); else if (a) await loadCandles(true); });
every(4000, async () => { if (a) await loadFeed(false); });
every(20000, async () => { if (await live()) { P = (await pairs()).map(view); paintPool(); } else { P = []; paintPool(); } });
