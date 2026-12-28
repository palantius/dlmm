// market.js: what /terminal and /dashboard share: the market feed (/api/market/*, bot/market.mjs), number formats and
// the small pieces both draw (change badges, sparklines, the launches table).
import { getJson, esc, usd, tokImg } from './util.js';
import { BY_ADDR, ETH } from './tokens.js';
import { CHAIN } from './config.js';

const get = (p) => getJson('/api/market/' + p, { timeout: 15000 }).then((r) => { if (!r.ok) throw new Error(r.error || 'no answer'); return r; });
export const overview = () => get('overview');
export const candles = (a, tf, n = 400) => get(`candles?t=${a}&tf=${tf}&n=${n}`);
export const trades = (a, n = 60) => get(`trades?n=${n}${a ? `&t=${a}` : ''}`);
export const launches = () => get('launches');

/** the listed token behind a market row, with ETH in WETH's place */
export function tok(a, s) {
  const t = BY_ADDR[String(a).toLowerCase()];
  if (s === 'ETH') return { a, s: 'ETH', n: 'Ether', logo: ETH.logo, k: 'major' };
  return t || { a, s: s || '?', n: s || '?', logo: '' };
}
export function px(p) {
  if (!Number.isFinite(p) || p <= 0) return '-';
  if (p >= 1000) return p.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (p >= 1) return p.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: p >= 100 ? 2 : 3 });
  if (p >= 0.001) return p.toPrecision(4);
  // 0.0₅397: how many zeros follow the point, then the digits
  const e = Math.floor(-Math.log10(p)), d = (p * 10 ** (e + 1)).toPrecision(3).replace('.', '').slice(0, 3);
  return `0.0${String(e).replace(/\d/g, (c) => '₀₁₂₃₄₅₆₇₈₉'[c])}${d}`;
}
export const qty = (n) => (n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e4 ? (n / 1e3).toFixed(1) + 'K' : n >= 100 ? n.toFixed(1) : n >= 1 ? n.toFixed(3) : n > 0 ? n.toPrecision(3) : '0');
export const big = (n) => (n == null ? '-' : n > 0 && n < 0.01 ? '<$0.01' : usd(n));
/** a change in percent: an arrow and a number, so it never rests on colour alone */
export function chg(v, dp = 2) {
  if (v == null || !Number.isFinite(v)) return '<span class="chg">-</span>';
  const k = Math.abs(v) < 0.005 ? '' : v > 0 ? 'up' : 'dn';
  return `<span class="chg ${k}">${k ? `<i aria-hidden="true">${k === 'up' ? '▲' : '▼'}</i>` : ''}<span class="sr">${k === 'dn' ? 'down ' : k ? 'up ' : ''}</span>${Math.abs(v).toFixed(Math.abs(v) >= 100 ? 0 : dp)}%</span>`;
}
export function spark(v, w = 74, h = 24) {
  if (!v || v.length < 2) return '';
  const lo = Math.min(...v), hi = Math.max(...v), k = hi - lo || 1, up = v.at(-1) >= v[0];
  const pts = v.map((p, i) => `${((i / (v.length - 1)) * (w - 2) + 1).toFixed(1)},${(h - 2 - ((p - lo) / k) * (h - 4)).toFixed(1)}`);
  return `<svg class="spk ${up ? 'up' : 'dn'}" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" aria-hidden="true"><polyline points="${pts.join(' ')}"/></svg>`;
}
export const clock = (t, sec = true) => new Date(t * 1000).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', ...(sec ? { second: '2-digit' } : {}) });
export const since = (t) => { const s = Math.max(0, Math.round(Date.now() / 1000 - t)); return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 86400)}d`; };
export const txUrl = (h) => `${CHAIN.explorer}/tx/${h}`;

/** runs `f` now and every `ms`, only while the page is visible; returns { now, stop } */
export function every(ms, f) {
  let t = 0, on = true, busy = false;
  const go = async () => { clearTimeout(t); if (!on) return; if (!document.hidden && !busy) { busy = true; try { await f(); } catch { /* the caller shows its own state */ } busy = false; } t = setTimeout(go, ms); };
  document.addEventListener('visibilitychange', () => { if (!document.hidden) go(); });
  go();
  return { now: go, stop() { on = false; clearTimeout(t); } };
}

export function tapeRows(list, all) {
  return list.map(([t, side, u, q, p, tx, a]) => {
    const k = tok(a, a === '0x0bd7d308f8e1639fab988df18a8011f41eacad73' ? 'ETH' : undefined);
    return `<a class="tr ${side > 0 ? 'up' : 'dn'}${u >= 10000 ? ' whale' : ''}" href="${txUrl(esc(tx))}" target="_blank" rel="noopener"><span>${clock(t)}</span><span class="sd"><i aria-hidden="true">${side > 0 ? '▲' : '▼'}</i>${side > 0 ? 'Buy' : 'Sell'}</span>${all ? `<span class="tkn">${tokImg(k, 18)}${esc(k.s)}</span>` : ''}<span class="r">${px(p)}</span><span class="r">${qty(q)}</span><span class="r b">${big(u)}</span></a>`;
  }).join('');
}
export function launchRows(list) {
  return list.map((x) => `<a class="lr" href="${CHAIN.explorer}/token/${esc(x.token)}" target="_blank" rel="noopener"><span class="nm"><i class="ltr" aria-hidden="true">${esc([...x.symbol][0] || '?')}</i><span><b>${esc(x.symbol)}</b><small>${esc(x.name)}</small></span></span><span>${since(x.time)}</span><span>${esc(x.pair)}</span><span class="r">${x.price ? '$' + px(x.price) : '-'}</span><span class="r">${big(x.mcap)}</span><span class="r">${chg(x.change, 1)}</span><span class="r">${x.trades.toLocaleString('en-US')}</span><span class="r b">${big(x.vol)}</span></a>`).join('');
}
export const LAUNCH_HEAD = '<div class="lr th"><span>Token</span><span>Age</span><span>Paired with</span><span class="r">Price</span><span class="r">Market cap</span><span class="r">Since open</span><span class="r">Trades</span><span class="r">Volume</span></div>';
