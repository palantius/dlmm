// Small shared helpers for every page.

export const $ = (s, el = document) => el.querySelector(s);
export const $$ = (s, el = document) => [...el.querySelectorAll(s)];

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function usd(n, { cents = false, sign = false } = {}) {
  const v = Number(n) || 0;
  const a = Math.abs(v);
  const s = sign ? (v > 0 ? '+' : v < 0 ? '-' : '') : v < 0 ? '-' : '';
  if (a >= 1e9) return `${s}$${(a / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `${s}$${(a / 1e6).toFixed(2)}M`;
  if (a >= 1e4) return `${s}$${(a / 1e3).toFixed(1)}K`;
  if (cents || a < 100) return `${s}$${a.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return `${s}$${Math.round(a).toLocaleString('en-US')}`;
}

export function eth(wei, dp = 4) {
  const v = typeof wei === 'bigint' ? Number(wei) / 1e18 : Number(wei) || 0;
  if (v === 0) return '0 ETH';
  if (v < 0.0001) return '<0.0001 ETH';
  return `${v.toFixed(dp).replace(/\.?0+$/, '')} ETH`;
}

export function ago(ts) {
  const s = Math.max(0, Math.floor(Date.now() / 1000 - Number(ts)));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

export const short = (a) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : '');

export function price(p) {
  const v = Number(p) || 0;
  if (v >= 1000) return v.toLocaleString('en-US', { maximumFractionDigits: 0 });
  if (v >= 1) return v.toLocaleString('en-US', { maximumFractionDigits: 2 });
  return v.toPrecision(3);
}

// The round market bubble: a 64px logo tile, a one-colour mark drawn with a CSS mask, or a lettered tile.
// a token's logo in a round frame (js/tokens.js entries: { s, logo })
export function tokImg(t, size = 28) {
  const s = Number(size) || 28;
  return `<span class="tk-l" style="--s:${s}px"><img src="${esc(t?.logo || '/brand/sun-96.webp')}" alt="" width="${s}" height="${s}" loading="lazy" decoding="async"></span>`;
}
// two logos, the pair's, overlapped
export const pairImg = (x, y, size = 28) => `<span class="tk-pair" style="--s:${size}px">${tokImg(x, size)}${tokImg(y, size)}</span>`;

export async function getJson(url, { timeout = 9000 } = {}) {
  const r = await fetch(url, { signal: AbortSignal.timeout(timeout) });
  if (!r.ok) throw new Error(`${url} ${r.status}`);
  return r.json();
}

// Count a number up to its value once, the way the reference site does.
export function countTo(el, to, fmt, ms = 1400) {
  if (!el) return;
  const from = Number(el.dataset.v || 0);
  el.dataset.v = to;
  if (matchMedia('(prefers-reduced-motion: reduce)').matches || from === to) { el.textContent = fmt(to); return; }
  const t0 = performance.now();
  const step = (t) => {
    const k = Math.min(1, (t - t0) / ms);
    const e = 1 - Math.pow(1 - k, 3);
    el.textContent = fmt(from + (to - from) * e);
    if (k < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}
