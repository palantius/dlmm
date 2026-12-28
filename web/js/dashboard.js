// Dashboard (/dashboard): every listed market at once, from the same feed as the terminal (js/market.js). The map is a
// squarified treemap: area by 24h volume (square root), colour by 24h change, bronze to bone to green.
import './shell.js';
import { $, esc, tokImg, usd } from './util.js';
import { overview, trades, launches, tok, px, big, chg, spark, every, tapeRows, launchRows, LAUNCH_HEAD } from './market.js';
import { live, pairs, view } from './chain.js';

let O = null, sort = { k: 'vol', d: -1 };
const set = (id, h) => { const e = $('#' + id); if (e && e.innerHTML !== h) e.innerHTML = h; };
const url = (t) => `/terminal?t=${encodeURIComponent(t.s)}`;

const mix = (a, b, k) => a.map((v, i) => Math.round(v + (b[i] - v) * k));
function heat(v) { const k = Math.min(1, Math.abs(v || 0) / 5) ** .8; return `rgb(${mix([235, 229, 211], v >= 0 ? [76, 158, 107] : [208, 138, 60], k).join(',')})`; }
/** squarify: rows of tiles whose shapes stay near square */
function treemap(items, W, H) {
  const sum = items.reduce((s, i) => s + i.w, 0), out = []; let x = 0, y = 0, w = W, h = H, L = items.map((i) => ({ ...i, area: (i.w / sum) * W * H }));
  const worst = (r, s) => { const t = r.reduce((a, i) => a + i.area, 0); return Math.max(...r.map((i) => Math.max((s * s * i.area) / (t * t), (t * t) / (s * s * i.area)))); };
  while (L.length) {
    const s = Math.min(w, h); let r = [L[0]], i = 1; while (i < L.length && worst([...r, L[i]], s) <= worst(r, s)) r.push(L[i++]);
    const t = r.reduce((a, k) => a + k.area, 0) / s; let o = 0;
    for (const k of r) { const l = k.area / t; out.push(w >= h ? { ...k, x, y: y + o, w: t, h: l } : { ...k, x: x + o, y, w: l, h: t }); o += l; }
    if (w >= h) { x += t; w -= t; } else { y += t; h -= t; } L = L.slice(i);
  }
  return out;
}
function map() {
  const box = $('#tree'), b = box.getBoundingClientRect(), L = O.tokens.filter((t) => t.p != null && t.vol > 0).sort((x, y) => y.vol - x.vol).map((t) => ({ t, w: Math.sqrt(t.vol) + 4 })); if (!L.length || b.width < 40) return;
  set('tree', treemap(L, b.width, b.height).map(({ t, x, y, w, h }) => { const f = Math.max(9, Math.min(26, w / 4.6, h / 2.7)), n = tok(t.a, t.s).n; return `<a href="${url(t)}" style="left:${(x + 1).toFixed(1)}px;top:${(y + 1).toFixed(1)}px;width:${Math.max(0, w - 2).toFixed(1)}px;height:${Math.max(0, h - 2).toFixed(1)}px;background:${heat(t.d1)};--fs:${f.toFixed(1)}px" title="${esc(n)}: $${px(t.p)}, ${t.d1 > 0 ? '+' : ''}${t.d1.toFixed(2)}% in 24h, ${big(t.vol)} traded">${w > 30 && h > 20 ? `<b>${esc(t.s)}</b>` : ''}${w > 46 && h > 36 ? `<small>${t.d1 > 0 ? '+' : ''}${t.d1.toFixed(2)}%</small>` : ''}</a>`; }).join(''));
}
const row = (t) => `<a class="mkt-row" href="${url(t)}">${tokImg(tok(t.a, t.s), 26)}<span class="n"><b>${esc(t.s)}</b><small>${big(t.vol)}</small></span>${spark(t.spark, 58, 22)}<span class="p"><b>${px(t.p)}</b>${chg(t.d1)}</span></a>`;
const COLS = [['s', 'Market', (t) => t.s], ['p', 'Price', (t) => t.p], ['h1', '1h', (t) => t.h1], ['d1', '24h', (t) => t.d1], ['hi', 'High 24h', (t) => t.hi], ['lo', 'Low 24h', (t) => t.lo], ['vol', 'Volume 24h', (t) => t.vol], ['n', 'Trades', (t) => t.n]];
function tbl() {
  const f = COLS.find((c) => c[0] === sort.k)[2], L = O.tokens.filter((t) => t.p != null).sort((a, b) => { const x = f(a), y = f(b); return (typeof x === 'string' ? x.localeCompare(y) : x - y) * sort.d; });
  set('tbl', `<table><thead><tr>${COLS.map(([k, l]) => `<th scope="col" aria-sort="${k === sort.k ? (sort.d > 0 ? 'ascending' : 'descending') : 'none'}"><button type="button" data-k="${k}">${l}${k === sort.k ? (sort.d > 0 ? ' ↑' : ' ↓') : ''}</button></th>`).join('')}<th scope="col"><button type="button" tabindex="-1" style="cursor:default">Last day</button></th></tr></thead><tbody>${L.map((t) => { const k = tok(t.a, t.s); return `<tr><td><a href="${url(t)}">${tokImg(k, 24)}${esc(t.s)} <small>${esc(k.n)}</small></a></td><td>${px(t.p)}</td><td>${chg(t.h1)}</td><td>${chg(t.d1)}</td><td>${px(t.hi)}</td><td>${px(t.lo)}</td><td>${big(t.vol)}</td><td>${t.n.toLocaleString('en-US')}</td><td>${spark(t.spark)}</td></tr>`; }).join('')}</tbody></table>`);
}
function paint() {
  const L = O.tokens.filter((t) => t.p != null), e = L.find((t) => t.s === 'ETH'), st = L.filter((t) => t.s !== 'ETH'), up = st.filter((t) => t.d1 > 0.005).length, dn = st.filter((t) => t.d1 < -0.005).length, vol = L.reduce((s, t) => s + t.vol, 0), act = st.filter((t) => t.vol > 0);
  if (e) { set('k-eth', '$' + px(e.p)); set('k-eth-s', `${chg(e.d1)} in 24h`); }
  set('k-vol', usd(vol)); set('k-vol-s', `${big(st.reduce((s, t) => s + t.vol, 0))} in stock tokens`); set('k-n', L.reduce((s, t) => s + t.n, 0).toLocaleString('en-US')); set('k-n-s', `across ${L.length} markets`);
  set('k-br', `${up} <span style="color:var(--dim);font-weight:400">/</span> ${dn}`); set('k-br-s', 'stock tokens rising / falling'); set('k-l', (O.launches24 ?? 0).toLocaleString('en-US'));
  set('mv-up', act.filter((t) => t.d1 > 0).sort((a, b) => b.d1 - a.d1).slice(0, 6).map(row).join('') || '<div class="mkt-wait">Nothing is up right now</div>'); set('mv-dn', act.filter((t) => t.d1 < 0).sort((a, b) => a.d1 - b.d1).slice(0, 6).map(row).join('') || '<div class="mkt-wait">Nothing is down right now</div>'); set('mv-vol', [...L].sort((a, b) => b.vol - a.vol).slice(0, 6).map(row).join(''));
  map(); tbl(); const h = O.from ? (Date.now() / 1000 - O.from) / 3600 : 0; $('#cov').textContent = h < 24 ? `The feed holds ${Math.max(1, Math.round(h))} hours so far, so 24h figures cover that much.` : 'Read from on-chain swaps, in dollars.';
}
$('#tbl').addEventListener('click', (e) => { const b = e.target.closest('[data-k]'); if (!b) return; sort = sort.k === b.dataset.k ? { k: sort.k, d: -sort.d } : { k: b.dataset.k, d: b.dataset.k === 's' ? 1 : -1 }; tbl(); $(`[data-k="${sort.k}"]`)?.focus(); });
let rz; addEventListener('resize', () => { clearTimeout(rz); rz = setTimeout(() => O && map(), 120); });

every(6000, async () => { const t0 = performance.now(); try { O = await overview(); set('t-st', `<i class="dot"></i>Live, block ${O.block.toLocaleString('en-US')}, ${Math.round(performance.now() - t0)} ms`); paint(); } catch { set('t-st', '<i class="dot off"></i>The market feed is not answering. Trying again.'); } });
every(8000, async () => { const r = await launches(); set('launch', `<div class="lt">${LAUNCH_HEAD}${launchRows(r.launches)}</div>`); });
every(4000, async () => { const r = await trades(null, 60); set('tape', `<div class="tp all"><div class="tr th"><span>Time</span><span>Side</span><span>Token</span><span class="r">Price</span><span class="r">Amount</span><span class="r">Value</span></div>${tapeRows(r.trades, true)}</div>`); });
every(30000, async () => { if (!(await live())) { set('k-p', '-'); return; } const v = (await pairs()).map(view), f = v.filter((x) => x.reserveX > 0n || x.reserveY > 0n); set('k-p', String(v.length)); set('k-p-s', f.length ? `${f.length} with liquidity` : 'open, waiting for liquidity'); });
