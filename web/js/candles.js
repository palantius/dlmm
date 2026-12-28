// candles.js: the price chart of /terminal. One canvas: candles, volume under them, studies over them, a crosshair with
// its readout. Drag to move, wheel or pinch to zoom, double click to go back to now. No library.
//   const c = candleChart(el, { onRead, onPick }); c.set(rows, tf, { reset }); c.studies({ ema20: true }); c.lines([{ p, label, kind }])
import { px, qty } from './market.js';

export const INK = { up: '#0f7a3a', dn: '#d08a3c', dnEdge: '#9a5f1c', grid: 'rgba(24,62,42,.10)', text: 'rgba(20,48,31,.72)', ink: '#14301f', surf: '#f8f5ea' };
export const STUDY = { ema20: { label: 'EMA 20', c: '#1f4f9c' }, ema50: { label: 'EMA 50', c: '#9a7fd1' }, vwap: { label: 'VWAP', c: '#14301f' }, boll: { label: 'Bollinger 20, 2', c: '#6f7d74' } };

const ema = (v, n) => { const k = 2 / (n + 1), o = []; let e = v[0]; v.forEach((x, i) => { e = i ? x * k + e * (1 - k) : x; o.push(i >= n - 1 ? e : null); }); return o; };
const vwap = (r) => { let d = -1, a = 0, b = 0; return r.map((c) => { const day = Math.floor(c[0] / 86400); if (day !== d) { d = day; a = b = 0; } a += ((c[2] + c[3] + c[4]) / 3) * c[5]; b += c[5]; return b > 0 ? a / b : null; }); };
const boll = (v, n = 20, m = 2) => v.map((_, i) => { if (i < n - 1) return null; const w = v.slice(i - n + 1, i + 1), a = w.reduce((s, x) => s + x, 0) / n, d = Math.sqrt(w.reduce((s, x) => s + (x - a) ** 2, 0) / n); return [a - m * d, a, a + m * d]; });
function ticks(lo, hi, n) { const raw = (hi - lo) / n, p = 10 ** Math.floor(Math.log10(raw)), s = [1, 2, 2.5, 5, 10].map((k) => k * p).find((k) => k >= raw) || raw, o = []; for (let v = Math.ceil(lo / s) * s; v <= hi; v += s) o.push(v); return o; }

export function candleChart(box, { onRead, onPick } = {}) {
  const cv = document.createElement('canvas'), g = cv.getContext('2d'); cv.tabIndex = 0; cv.setAttribute('role', 'img'); box.appendChild(cv);
  let R = [], tf = 5, view = 96, off = 0, on = {}, S = {}, L = [], cur = null, W = 0, H = 0, raf = 0, scale = null;
  const axis = () => (W < 520 ? 66 : 78), slots = () => Math.min(view, 600);
  const redraw = () => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; draw(); }); };
  const size = () => { const b = box.getBoundingClientRect(), d = Math.min(devicePixelRatio || 1, 2); W = b.width; H = b.height; cv.width = W * d; cv.height = H * d; g.setTransform(d, 0, 0, d, 0, 0); redraw(); };
  new ResizeObserver(size).observe(box);

  function compute() { const c = R.map((x) => x[4]); S = { ema20: on.ema20 && ema(c, 20), ema50: on.ema50 && ema(c, 50), vwap: on.vwap && vwap(R), boll: on.boll && boll(c) }; }
  function draw() {
    g.clearRect(0, 0, W, H); if (!R.length || W < 40) return;
    const ax = axis(), w = W - ax, bot = 22, volH = Math.round(H * .17), top = 10, ph = H - bot - volH - 14, n = slots(), step = w / n, last = R.length - 1 - off, a = Math.max(0, Math.floor(last - n + 1)), z = Math.min(R.length - 1, Math.ceil(last));
    const X = (i) => w - (last - i + .5) * step - step * 1.5, vis = R.slice(a, z + 1); if (!vis.length) return;
    let lo = Math.min(...vis.map((c) => c[3])), hi = Math.max(...vis.map((c) => c[2]));
    if (S.boll) for (let i = a; i <= z; i++) if (S.boll[i]) { lo = Math.min(lo, S.boll[i][0]); hi = Math.max(hi, S.boll[i][2]); }
    const span0 = hi - lo || hi * .002; for (const l of L) if (l.p > lo - span0 * .6 && l.p < hi + span0 * .6) { lo = Math.min(lo, l.p); hi = Math.max(hi, l.p); }
    const pad = (hi - lo || hi * .002) * .08; lo -= pad; hi += pad;
    const Y = (p) => top + ((hi - p) / (hi - lo)) * ph, V = Math.max(...vis.map((c) => c[5]), 1), base = H - bot; scale = { lo, hi, top, ph, X, a, z, step, w };
    g.font = '11px "Geist Mono", ui-monospace, monospace'; g.textBaseline = 'middle'; g.lineWidth = 1;
    for (const t of ticks(lo, hi, Math.max(3, Math.round(ph / 62)))) { const y = Math.round(Y(t)) + .5; g.strokeStyle = INK.grid; g.beginPath(); g.moveTo(0, y); g.lineTo(w, y); g.stroke(); if (Math.abs(y - Y(R.at(-1)[4])) < 15) continue; g.fillStyle = INK.text; g.textAlign = 'left'; g.fillText(px(t), w + 8, y); }
    // times: whole steps of the clock, about one label per 90 px
    const mins = tf * n, every = [5, 15, 30, 60, 120, 240, 360, 720, 1440, 2880, 7200].find((m) => m >= mins / (w / 92)) || 7200, tz = new Date().getTimezoneOffset() * 60; g.textAlign = 'center';
    for (let i = a; i <= z; i++) { const t = R[i][0] - tz; if (t % (every * 60) < tf * 60 && (t % (every * 60) === 0)) { const x = Math.round(X(i)) + .5; if (x < 24 || x > w - 20) continue; g.strokeStyle = INK.grid; g.beginPath(); g.moveTo(x, top); g.lineTo(x, base); g.stroke(); g.fillStyle = INK.text; const d = new Date(R[i][0] * 1000); g.fillText(t % 86400 === 0 ? d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) : d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }), x, H - bot / 2); } }
    g.save(); g.beginPath(); g.rect(0, 0, w, H - bot + 1); g.clip();
    if (S.boll) { g.fillStyle = 'rgba(111,125,116,.10)'; g.beginPath(); let st = false; for (let i = a; i <= z; i++) if (S.boll[i]) { g[st ? 'lineTo' : 'moveTo'](X(i), Y(S.boll[i][2])); st = true; } for (let i = z; i >= a; i--) if (S.boll[i]) g.lineTo(X(i), Y(S.boll[i][0])); g.closePath(); g.fill(); }
    const bw = Math.max(1, Math.min(16, step - Math.max(1, Math.min(2, step * .28))));
    for (let i = a; i <= z; i++) {
      const [, o, h, l, c, v] = R[i], x = X(i), up = c >= o; g.fillStyle = up ? INK.up : INK.dn; g.strokeStyle = up ? INK.up : INK.dnEdge;
      if (v > 0) { g.globalAlpha = .34; const vh = Math.max(1, (v / V) * volH); g.fillRect(x - bw / 2, base - vh, bw, vh); g.globalAlpha = 1; }
      const y1 = Y(Math.max(o, c)), bh = Math.max(1, Math.abs(Y(o) - Y(c))); g.lineWidth = bw > 5 ? 1.4 : 1; g.beginPath(); g.moveTo(x, Y(h)); g.lineTo(x, y1); g.moveTo(x, y1 + bh); g.lineTo(x, Y(l)); g.stroke();
      // rising candles are hollow and falling ones solid, so the two read apart without colour
      if (up && bw > 5 && bh > 3) { g.fillStyle = INK.surf; g.fillRect(x - bw / 2, y1, bw, bh); g.strokeRect(x - bw / 2 + .7, y1 + .7, bw - 1.4, bh - 1.4); } else { g.fillRect(x - bw / 2, y1, bw, bh); if (!up && bw > 5 && bh > 3) { g.lineWidth = 1; g.strokeRect(x - bw / 2 + .5, y1 + .5, bw - 1, bh - 1); } }
    }
    const line = (v, c, dash) => { if (!v) return; g.strokeStyle = c; g.lineWidth = 2; g.lineJoin = 'round'; g.setLineDash(dash || []); g.beginPath(); let st = false; for (let i = a; i <= z; i++) { if (v[i] == null) { st = false; continue; } g[st ? 'lineTo' : 'moveTo'](X(i), Y(v[i])); st = true; } g.stroke(); g.setLineDash([]); };
    if (S.boll) line(S.boll.map((b) => b && b[1]), STUDY.boll.c); line(S.ema50, STUDY.ema50.c); line(S.ema20, STUDY.ema20.c); line(S.vwap, STUDY.vwap.c, [2, 4]);
    g.restore();
    const tag = (p, text, bg, fg, x0 = w + 1) => { const y = Math.max(top + 6, Math.min(base - 8, Y(p))); g.fillStyle = bg; g.beginPath(); g.roundRect(x0, y - 9, ax - 3, 18, 4); g.fill(); g.fillStyle = fg; g.textAlign = 'left'; g.fillText(text, x0 + 7, y + .5); };
    for (const l of L) { if (l.p < lo || l.p > hi) continue; const y = Math.round(Y(l.p)) + .5; g.strokeStyle = INK.text; g.lineWidth = 1.5; g.setLineDash([6, 4]); g.beginPath(); g.moveTo(0, y); g.lineTo(w, y); g.stroke(); g.setLineDash([]); g.font = '600 11px Commissioner, sans-serif'; const tw = g.measureText(l.label).width + 14; g.fillStyle = INK.surf; g.beginPath(); g.roundRect(8, y - 20, tw, 17, 4); g.fill(); g.fillStyle = INK.ink; g.textAlign = 'left'; g.fillText(l.label, 15, y - 11); g.font = '11px "Geist Mono", ui-monospace, monospace'; }
    const now = R.at(-1), nup = now[4] >= now[1], ny = Y(now[4]); if (ny > top && ny < base) { g.strokeStyle = nup ? INK.up : INK.dnEdge; g.lineWidth = 1; g.setLineDash([2, 3]); g.beginPath(); g.moveTo(0, ny); g.lineTo(w, ny); g.stroke(); g.setLineDash([]); } tag(now[4], px(now[4]), nup ? INK.up : INK.dnEdge, '#fff');
    let i = R.length - 1;
    if (cur) { i = Math.max(a, Math.min(z, Math.round(last - (w - step * 1.5 - cur.x) / step + .5))); const x = Math.round(X(i)) + .5; g.strokeStyle = 'rgba(20,48,31,.5)'; g.lineWidth = 1; g.beginPath(); g.moveTo(x, top); g.lineTo(x, base); if (cur.y < base) { g.moveTo(0, cur.y + .5); g.lineTo(w, cur.y + .5); } g.stroke(); if (cur.y > top && cur.y < top + ph + 6) tag(hi - ((cur.y - top) / ph) * (hi - lo), px(hi - ((cur.y - top) / ph) * (hi - lo)), INK.ink, '#fff'); const d = new Date(R[i][0] * 1000), s = d.toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }), tw = g.measureText(s).width + 14, tx = Math.max(0, Math.min(w - tw, x - tw / 2)); g.fillStyle = INK.ink; g.beginPath(); g.roundRect(tx, H - bot + 1, tw, 19, 4); g.fill(); g.fillStyle = '#fff'; g.textAlign = 'left'; g.fillText(s, tx + 7, H - bot + 11); }
    onRead && onRead(R[i], { hover: !!cur, study: Object.fromEntries(Object.keys(STUDY).filter((k) => S[k] && S[k][i] != null).map((k) => [k, k === 'boll' ? S[k][i][1] : S[k][i]])) });
  }
  const clampOff = () => { off = Math.max(-2, Math.min(Math.max(0, R.length - 12), off)); };
  const zoom = (k, x) => { const ax = axis(), f = Math.max(0, Math.min(1, (W - ax - x) / (W - ax))), old = view; view = Math.max(16, Math.min(Math.max(24, Math.min(600, R.length + 4)), view * k)); off += (old - view) * f; if (off < 1 && f < .12) off = 0; clampOff(); redraw(); };
  // pointers: hover reads, drag moves, two fingers zoom
  const pts = new Map(); let drag = null;
  const at = (e) => { const b = cv.getBoundingClientRect(); return { x: e.clientX - b.left, y: e.clientY - b.top }; };
  cv.addEventListener('pointerdown', (e) => { cv.setPointerCapture(e.pointerId); pts.set(e.pointerId, at(e)); drag = { x: at(e).x, off, moved: false, gap: 0, view }; if (pts.size === 2) { const [a, b] = [...pts.values()]; drag.gap = Math.abs(a.x - b.x) || 1; } });
  cv.addEventListener('pointermove', (e) => {
    const p = at(e); if (pts.has(e.pointerId)) pts.set(e.pointerId, p);
    if (pts.size === 2 && drag) { const [a, b] = [...pts.values()], gap = Math.abs(a.x - b.x) || 1; view = Math.max(16, Math.min(600, drag.view * (drag.gap / gap))); clampOff(); redraw(); return; }
    if (drag && pts.size === 1) { const d = p.x - drag.x; if (Math.abs(d) > 3) drag.moved = true; if (drag.moved) { off = drag.off + d / ((W - axis()) / slots()); clampOff(); } }
    cur = p; redraw();
  });
  const up = (e) => { if (drag && !drag.moved && pts.size === 1 && onPick && scale && e.type === 'pointerup' && e.altKey) { const p = at(e); onPick(scale.hi - ((p.y - scale.top) / scale.ph) * (scale.hi - scale.lo)); } pts.delete(e.pointerId); if (!pts.size) drag = null; if (e.pointerType === 'touch') { cur = null; redraw(); } };
  cv.addEventListener('pointerup', up); cv.addEventListener('pointercancel', up); cv.addEventListener('pointerleave', () => { if (!drag) { cur = null; redraw(); } });
  cv.addEventListener('wheel', (e) => { e.preventDefault(); if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) { off -= e.deltaX / ((W - axis()) / slots()); clampOff(); redraw(); } else zoom(Math.exp(Math.max(-60, Math.min(60, e.deltaY)) * .004), at(e).x); }, { passive: false });
  cv.addEventListener('dblclick', () => { off = 0; view = W < 520 ? 48 : 96; redraw(); });
  cv.addEventListener('keydown', (e) => { const k = { ArrowLeft: () => { off += 4; }, ArrowRight: () => { off -= 4; }, '+': () => zoom(.85, W), '=': () => zoom(.85, W), '-': () => zoom(1.18, W), Home: () => { off = 0; } }[e.key]; if (k) { e.preventDefault(); e.stopPropagation(); k(); clampOff(); redraw(); } });
  return {
    set(rows, t, { reset = false } = {}) { const grew = !reset && off > 1 && R.length ? rows.filter((r) => r[0] > R.at(-1)[0]).length : 0; R = rows; tf = t; if (reset) { off = 0; view = W && W < 520 ? 48 : 96; } off += grew; compute(); redraw(); if (R.length) cv.setAttribute('aria-label', `Price chart, ${R.length} candles of ${t} minutes. Last price ${px(R.at(-1)[4])} dollars.`); },
    studies(o) { on = { ...o }; compute(); redraw(); }, lines(l) { L = l; redraw(); }, rows: () => R, redraw,
  };
}
