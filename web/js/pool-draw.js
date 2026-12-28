// pool-draw.js: the pool page's drawings. No chain reads here; js/pool.js hands in numbers.
//   dotGrid(el, o)       one column of rounded squares per bin, coloured by the token the bin holds
//   RangeSlider          two handles over a small liquidity histogram, in whole bins, mouse, touch and keyboard
//   priceChart(el, o)    the swap price over time (a step line), with shaded range bands labelled at the right edge
// Colours are Palantius's bin colours (css/pal.css .bins): token X (bins above the pool price) deep green, token Y pale green.
import { esc } from './util.js';

const XC = '#1c7a4b';
const YC = '#8cc9a6';
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const r1 = (v) => Math.round(v * 10) / 10;

// ---------------------------------------------------------------- the dot grid
const ORDER = ['outline', 'dim', 'fill'];

/**
 * @param {HTMLElement} el  a positioned box with a height (css .pt-dots)
 * @param {object} o
 * @param {{ id: number, parts: { outline?: {x,y}, dim?: {x,y}, fill?: {x,y} } }[]} o.cols  bins in id order; x and y are
 *   the value of each token in one unit. Parts stack bottom to top as outline, dim, fill.
 * @param {'stack'|'overlay'} [o.mode]  stack: every part on one scale; overlay: the outline part on its own scale from
 *   the bottom, the others on theirs (used when the new shape has no amounts yet)
 * @param {number} o.active  the active bin id; its column gets the "Pool price" marker
 * @returns {{ perCol: number, cols: number }}  bins per column (wide ranges are grouped) and columns drawn
 */
export function dotGrid(el, { cols, mode = 'stack', active, label = 'Pool price' }) {
  const W = Math.max(120, Math.round(el.clientWidth || 320));
  const H = Math.max(60, Math.round(el.clientHeight || 150));
  if (!cols.length) { el.innerHTML = ''; return { perCol: 1, cols: 0 }; }
  const maxCols = Math.max(8, Math.floor(W / 7));
  const k = Math.ceil(cols.length / maxCols);
  const groups = [];
  for (let i = 0; i < cols.length; i += k) {
    const part = cols.slice(i, i + k);
    const g = { lo: part[0].id, hi: part[part.length - 1].id, parts: {} };
    for (const kind of ORDER) {
      let x = 0, y = 0, has = false;
      for (const c of part) if (c.parts[kind]) { x += c.parts[kind].x || 0; y += c.parts[kind].y || 0; has = true; }
      if (has) g.parts[kind] = { x, y };
    }
    groups.push(g);
  }
  const n = groups.length;
  const colW = W / n;
  const rows = clamp(Math.floor(H / Math.min(Math.max(colW, 7), 16)), 6, 18);
  const rowH = H / rows;
  const dot = Math.max(2.5, Math.min(colW, rowH) * 0.76);
  const rx = r1(dot * 0.3);
  const tot = (p) => (p ? p.x + p.y : 0);
  // scales
  let maxAll = 0, maxOut = 0, maxRest = 0;
  for (const g of groups) {
    maxAll = Math.max(maxAll, ORDER.reduce((s, kd) => s + tot(g.parts[kd]), 0));
    maxOut = Math.max(maxOut, tot(g.parts.outline));
    maxRest = Math.max(maxRest, tot(g.parts.dim) + tot(g.parts.fill));
  }
  const count = (v, max) => (v > 0 && max > 0 ? Math.max(1, Math.round((v / max) * rows)) : 0);
  const cells = [];
  const cell = (ci, ri, color, kind) => {
    const cx = ci * colW + (colW - dot) / 2, cy = H - (ri + 1) * rowH + (rowH - dot) / 2;
    if (kind === 'outline') cells.push(`<rect x="${r1(cx + 0.6)}" y="${r1(cy + 0.6)}" width="${r1(dot - 1.2)}" height="${r1(dot - 1.2)}" rx="${rx}" fill="none" stroke="${color}" stroke-opacity=".7" stroke-width="1.2"/>`);
    else if (kind === 'bg') cells.push(`<rect x="${r1(cx)}" y="${r1(cy)}" width="${r1(dot)}" height="${r1(dot)}" rx="${rx}" fill="#14301f" fill-opacity=".055"/>`);
    else cells.push(`<rect x="${r1(cx)}" y="${r1(cy)}" width="${r1(dot)}" height="${r1(dot)}" rx="${rx}" fill="${color}"${kind === 'dim' ? ' fill-opacity=".3"' : ''}/>`);
  };
  groups.forEach((g, ci) => {
    const used = new Set();
    let base = 0;
    const paint = (kind, p, max, from) => {
      let m = count(tot(p), max);
      if (from + m > rows) m = rows - from;
      const ny = tot(p) > 0 ? Math.round((m * p.y) / tot(p)) : 0;
      for (let r = 0; r < m; r++) {
        cell(ci, from + r, r < ny ? YC : XC, kind);
        if (kind !== 'outline') used.add(from + r);
      }
      return m;
    };
    if (mode === 'overlay') {
      for (const kd of ['dim', 'fill']) if (g.parts[kd]) base += paint(kd, g.parts[kd], maxRest, base);
      if (g.parts.outline) paint('outline', g.parts.outline, maxOut, 0);
    } else {
      for (const kd of ORDER) if (g.parts[kd]) base += paint(kd, g.parts[kd], maxAll, base);
    }
    for (let r = 0; r < rows; r++) if (!used.has(r) && !(mode !== 'overlay' && g.parts.outline && r < count(tot(g.parts.outline), maxAll))) cell(ci, r, '', 'bg');
  });
  // the pool price: a dashed line through its column, or an arrow at the edge when the grid does not reach it
  let mark = '', tag = '';
  const ai = groups.findIndex((g) => active >= g.lo && active <= g.hi);
  if (ai >= 0) {
    const x = r1((ai + 0.5) * colW);
    mark = `<line x1="${x}" x2="${x}" y1="0" y2="${H}" stroke="#14301f" stroke-opacity=".6" stroke-width="1" stroke-dasharray="2 3"/>`;
    tag = `<span class="pt-pp" style="left:${clamp(((ai + 0.5) / n) * 100, 0, 100)}%">${esc(label)}</span>`;
  } else if (Number.isFinite(active)) {
    const left = active < groups[0].lo;
    tag = `<span class="pt-pp edge ${left ? 'l' : 'r'}">${left ? '&larr; ' : ''}${esc(label)}${left ? '' : ' &rarr;'}</span>`;
  }
  el.innerHTML = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" aria-hidden="true">${cells.join('')}${mark}</svg>${tag}`;
  return { perCol: k, cols: n };
}

// ---------------------------------------------------------------- the range slider
/**
 * Two handles in whole bins over a histogram of the pool's liquidity. new RangeSlider(el, { onInput(lo, hi), names,
 * text(id) }) then .set({ min, max, lo, hi, bars: [{ id, v, side: 'x'|'y'|'a', mine }], active }).
 */
export class RangeSlider {
  constructor(el, { onInput, names = ['Lowest bin', 'Highest bin'], text = (id) => String(id) }) {
    this.el = el; this.onInput = onInput; this.text = text;
    this.min = 0; this.max = 1; this.lo = 0; this.hi = 1; this.bars = []; this.active = null;
    el.classList.add('rs');
    el.innerHTML = '<div class="rs-track"><div class="rs-hist"></div><div class="rs-sel"></div><div class="rs-now"></div></div>'
      + `<button type="button" class="rs-h" data-h="lo" role="slider" aria-label="${esc(names[0])}"></button>`
      + `<button type="button" class="rs-h" data-h="hi" role="slider" aria-label="${esc(names[1])}"></button>`;
    this.track = el.querySelector('.rs-track');
    this.hist = el.querySelector('.rs-hist');
    this.sel = el.querySelector('.rs-sel');
    this.now = el.querySelector('.rs-now');
    this.h = { lo: el.querySelector('[data-h=lo]'), hi: el.querySelector('[data-h=hi]') };
    let drag = null, tap = null;
    const nearer = (id) => (Math.abs(id - this.lo) <= Math.abs(id - this.hi) ? 'lo' : 'hi');
    const grab = (e, h) => {
      const id = this.idAt(e.clientX);
      let which = h?.dataset.h || nearer(id);
      if (this.lo === this.hi && h) which = null; // decided by the first move
      drag = { which, x: e.clientX };
      el.setPointerCapture(e.pointerId);
      if (which && !h) this.move(which, id);
      (which ? this.h[which] : h || this.h.lo).focus({ preventScroll: true });
    };
    el.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      const h = e.target.closest('.rs-h');
      // a finger on the track waits to see what it does: a tap or a sideways drag moves the nearer handle, an up or down
      // swipe scrolls the page (css .rs is touch-action: pan-y) and leaves the range alone. Handles take it at once.
      if (e.pointerType === 'touch' && !h) { tap = { id: e.pointerId, x: e.clientX, y: e.clientY }; return; }
      grab(e, h);
      e.preventDefault();
    });
    el.addEventListener('pointermove', (e) => {
      if (tap && e.pointerId === tap.id) {
        const dx = e.clientX - tap.x, dy = e.clientY - tap.y;
        if (Math.abs(dx) > 8 && Math.abs(dx) > Math.abs(dy)) { tap = null; grab(e, null); }
        return;
      }
      if (!drag) return;
      if (!drag.which) { if (Math.abs(e.clientX - drag.x) < 2) return; drag.which = e.clientX < drag.x ? 'lo' : 'hi'; }
      this.move(drag.which, this.idAt(e.clientX));
    });
    const end = (e) => {
      if (tap && e.pointerId === tap.id) {
        if (e.type === 'pointerup' && Math.hypot(e.clientX - tap.x, e.clientY - tap.y) < 12) {
          const id = this.idAt(e.clientX), which = nearer(id);
          this.move(which, id);
          this.h[which].focus({ preventScroll: true });
        }
        tap = null;
      }
      if (drag) { drag = null; try { el.releasePointerCapture(e.pointerId); } catch {} }
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
    for (const which of ['lo', 'hi']) {
      this.h[which].addEventListener('keydown', (e) => {
        const v = which === 'lo' ? this.lo : this.hi;
        const step = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1, PageDown: -10, PageUp: 10 }[e.key];
        if (step) { this.move(which, v + step); e.preventDefault(); }
        else if (e.key === 'Home') { this.move(which, which === 'lo' ? this.min : this.lo); e.preventDefault(); }
        else if (e.key === 'End') { this.move(which, which === 'hi' ? this.max : this.hi); e.preventDefault(); }
      });
    }
  }
  idAt(clientX) {
    const r = this.track.getBoundingClientRect();
    const f = clamp((clientX - r.left) / Math.max(1, r.width), 0, 0.999999);
    return this.min + Math.floor(f * (this.max - this.min + 1));
  }
  move(which, id) {
    id = clamp(Math.round(id), this.min, this.max);
    let { lo, hi } = this;
    if (which === 'lo') lo = Math.min(id, hi); else hi = Math.max(id, lo);
    if (lo === this.lo && hi === this.hi) return;
    this.lo = lo; this.hi = hi;
    this.place();
    this.onInput?.(lo, hi);
  }
  pct(id) { return ((id - this.min + 0.5) / (this.max - this.min + 1)) * 100; }
  set({ min, max, lo, hi, bars, active }) {
    const same = min === this.min && max === this.max && (!bars || bars === this.bars) && (active === undefined || active === this.active);
    this.min = min; this.max = max; this.lo = clamp(lo, min, max); this.hi = clamp(hi, this.lo, max);
    if (bars) this.bars = bars;
    if (active !== undefined) this.active = active;
    if (same && this.hist.firstChild) this.place(); else this.draw();
  }
  draw() {
    const n = this.max - this.min + 1;
    const vmax = Math.max(...this.bars.map((b) => b.v), 1e-18);
    const w = 100 / n;
    const rects = this.bars.filter((b) => b.id >= this.min && b.id <= this.max).map((b) => {
      const h = b.v > 0 ? Math.max(4, (b.v / vmax) * 100) : 1.5;
      const c = b.side === 'x' ? XC : b.side === 'y' ? YC : '#0d4629';
      return `<rect data-id="${b.id}" x="${r1((b.id - this.min) * w + w * 0.12)}" y="${r1(100 - h)}" width="${r1(Math.max(w * 0.76, 0.2))}" height="${r1(h)}" fill="${c}"/>${b.mine ? `<rect x="${r1((b.id - this.min) * w)}" y="98" width="${r1(w)}" height="2" fill="#fff" fill-opacity=".8"/>` : ''}`;
    }).join('');
    this.hist.innerHTML = `<svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">${rects}</svg>`;
    this.place();
  }
  place() {
    const a = this.pct(this.lo), b = this.pct(this.hi), half = 50 / (this.max - this.min + 1);
    this.sel.style.left = `${a - half}%`;
    this.sel.style.width = `${b - a + 2 * half}%`;
    this.h.lo.style.left = `${a - half}%`;
    this.h.hi.style.left = `${b + half}%`;
    for (const r of this.hist.querySelectorAll('rect[data-id]')) {
      const id = Number(r.dataset.id);
      r.setAttribute('fill-opacity', id >= this.lo && id <= this.hi ? '.95' : '.28');
    }
    const on = this.active !== null && this.active >= this.min && this.active <= this.max;
    this.now.hidden = !on;
    if (on) this.now.style.left = `${this.pct(this.active)}%`;
    for (const which of ['lo', 'hi']) {
      const h = this.h[which], v = which === 'lo' ? this.lo : this.hi;
      h.setAttribute('aria-valuemin', String(which === 'lo' ? this.min : this.lo));
      h.setAttribute('aria-valuemax', String(which === 'hi' ? this.max : this.hi));
      h.setAttribute('aria-valuenow', String(v));
      h.setAttribute('aria-valuetext', this.text(v));
    }
  }
}

// ---------------------------------------------------------------- the price chart
// times in UTC, on every axis and readout
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const two = (v) => String(v).padStart(2, '0');
function timeLabel(t, span) {
  const d = new Date(t * 1000);
  if (span > 2.5 * 86400) return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
  return `${two(d.getUTCHours())}:${two(d.getUTCMinutes())}`;
}
function fullTime(t) {
  const d = new Date(t * 1000);
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${two(d.getUTCHours())}:${two(d.getUTCMinutes())} UTC`;
}

/**
 * @param {HTMLElement} el  a positioned box with a height (css .pt-plot)
 * @param {object} o
 * @param {{ t: number, p: number }[]} o.points  swap prices (unix seconds), oldest first
 * @param {number} o.from  @param {number} o.to  the window (unix seconds)
 * @param {number} o.now   the pool price now (drawn up to `to`)
 * @param {{ lo: number, hi: number, kind: 'new'|'held', label?: string }[]} [o.bands]  price bands
 * @param {(p: number) => string} o.fmt  price text
 */
export function priceChart(el, { points, from, to, now, bands = [], fmt }) {
  const W = Math.max(200, Math.round(el.clientWidth || 500));
  const H = Math.max(140, Math.round(el.clientHeight || 280));
  const pad = { l: 6, r: W < 420 ? 104 : 96, t: 14, b: 24 }; // narrow (phones): room for the 12 px right edge labels
  const iw = W - pad.l - pad.r, ih = H - pad.t - pad.b;
  // the step series inside the window: the last price before it opens the line, the price now closes it
  const before = points.filter((q) => q.t < from);
  const inside = points.filter((q) => q.t >= from && q.t <= to);
  const series = [];
  if (before.length) series.push({ t: from, p: before[before.length - 1].p });
  series.push(...inside);
  if (series.length && Number.isFinite(now) && now > 0) series.push({ t: to, p: now });
  const start = series.length ? series[0].t : from;
  // y range in log space: the line, the price now and every band
  const ps = [...series.map((q) => q.p), now, ...bands.flatMap((b) => [b.lo, b.hi])].filter((p) => Number.isFinite(p) && p > 0);
  let lo = Math.log(Math.min(...ps)), hi = Math.log(Math.max(...ps));
  if (!(hi > lo)) { lo -= 0.01; hi += 0.01; }
  const m = (hi - lo) * 0.1;
  lo -= m; hi += m;
  const X = (t) => pad.l + ((t - start) / Math.max(1, to - start)) * iw;
  const Y = (p) => pad.t + (1 - (Math.log(p) - lo) / (hi - lo)) * ih;
  const out = [];
  // grid and price ticks
  const ticks = [];
  for (let i = 0; i <= 3; i++) ticks.push(Math.exp(lo + ((hi - lo) * (i + 0.5)) / 4));
  const edges = bands.flatMap((b) => [Y(b.lo), Y(b.hi)]);
  const tickText = []; // drawn after the line (the halo is in css/pool.css), so the line never runs through a price label
  for (const p of ticks) {
    const y = Y(p), clear = edges.every((e) => Math.abs(e - (y - 8)) > 9); // the label sits above its line; skip it where a band edge runs through it
    out.push(`<line x1="${pad.l}" x2="${pad.l + iw}" y1="${r1(y)}" y2="${r1(y)}" stroke="#14301f" stroke-opacity=".08"/>`);
    if (clear) tickText.push(`<text x="${pad.l + 4}" y="${r1(y - 4)}" class="pc-tick">${esc(fmt(p))}</text>`);
  }
  // time ticks; a label that repeats the one before it (a date over a short span) is left out
  const span = to - start;
  const nt = W < 420 ? 3 : 5;
  let lastTime = '';
  for (let i = 0; i < nt; i++) {
    const t = start + (span * (i + 0.5)) / nt, text = timeLabel(t, span);
    if (text === lastTime) continue;
    lastTime = text;
    out.push(`<text x="${r1(X(t))}" y="${H - 6}" text-anchor="middle" class="pc-tick">${esc(text)}</text>`);
  }
  // bands: held bins as a dashed outline, the new range shaded
  const labels = [];
  for (const b of bands) {
    const y1 = Y(b.hi), y2 = Y(b.lo), h = Math.max(1.5, y2 - y1);
    if (b.kind === 'held') {
      out.push(`<rect x="${pad.l}" y="${r1(y1)}" width="${iw}" height="${r1(h)}" fill="#1c7a4b" fill-opacity=".07" stroke="#14301f" stroke-opacity=".4" stroke-dasharray="3 4"/>`);
    } else {
      out.push(`<rect x="${pad.l}" y="${r1(y1)}" width="${iw}" height="${r1(h)}" fill="${XC}" fill-opacity=".1"/>`
        + `<line x1="${pad.l}" x2="${pad.l + iw}" y1="${r1(y1)}" y2="${r1(y1)}" stroke="${XC}" stroke-opacity=".85" stroke-dasharray="5 4"/>`
        + `<line x1="${pad.l}" x2="${pad.l + iw}" y1="${r1(y2)}" y2="${r1(y2)}" stroke="${YC}" stroke-opacity=".85" stroke-dasharray="5 4"/>`);
      labels.push({ y: y1, text: `Max ${fmt(b.hi)}`, cls: 'max' }, { y: y2, text: `Min ${fmt(b.lo)}`, cls: 'min' });
    }
  }
  // the line and its area
  if (series.length) {
    let d = `M${r1(X(series[0].t))} ${r1(Y(series[0].p))}`;
    for (let i = 1; i < series.length; i++) d += `H${r1(X(series[i].t))}V${r1(Y(series[i].p))}`;
    const area = `${d}V${pad.t + ih}H${r1(X(series[0].t))}Z`;
    out.push(`<defs><linearGradient id="pc-g" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="#1c7a4b" stop-opacity=".28"/><stop offset="1" stop-color="#1c7a4b" stop-opacity="0"/></linearGradient></defs>`
      + `<path d="${area}" fill="url(#pc-g)"/><path d="${d}" fill="none" stroke="#1c7a4b" stroke-width="1.7" stroke-linejoin="round"/>`);
  }
  if (Number.isFinite(now) && now > 0) {
    const y = Y(now);
    out.push(`<line x1="${pad.l}" x2="${pad.l + iw}" y1="${r1(y)}" y2="${r1(y)}" stroke="#14301f" stroke-opacity=".35" stroke-dasharray="2 3"/><circle cx="${r1(pad.l + iw)}" cy="${r1(y)}" r="3.5" fill="#17492f"/>`);
    labels.push({ y, text: fmt(now), cls: 'now' });
  }
  // right edge labels, nudged apart so none overlap
  labels.sort((a, b) => a.y - b.y);
  for (let i = 1; i < labels.length; i++) if (labels[i].y - labels[i - 1].y < 17) labels[i].y = labels[i - 1].y + 17;
  const over = labels.length ? labels[labels.length - 1].y - (H - pad.b - 6) : 0;
  if (over > 0) labels.forEach((l) => { l.y -= over; });
  for (let i = labels.length - 2; i >= 0; i--) if (labels[i + 1].y - labels[i].y < 17) labels[i].y = labels[i + 1].y - 17;
  out.push(...tickText);
  const tags = labels.map((l) => `<span class="pc-tag ${l.cls}" style="top:${r1(l.y)}px">${esc(l.text)}</span>`).join('');
  el.innerHTML = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Swap price over time">${out.join('')}<g class="pc-x" visibility="hidden"><line y1="${pad.t}" y2="${pad.t + ih}" stroke="#fff" stroke-opacity=".4"/><circle r="4" fill="#1c7a4b" stroke="#fff" stroke-width="1.5"/></g></svg>${tags}<div class="pc-tip" hidden></div>`;
  // hover, or a finger (a tap or a sideways drag): the price in force at that time; a finger's readout stays 2 s after it lifts
  const svg = el.querySelector('svg'), cross = el.querySelector('.pc-x'), tip = el.querySelector('.pc-tip');
  const hide = () => { cross.setAttribute('visibility', 'hidden'); tip.hidden = true; };
  if (!series.length) return;
  let later = 0;
  el.onpointerdown = (e) => { if (e.pointerType !== 'mouse') { clearTimeout(later); el.onpointermove(e); } };
  el.onpointerleave = (e) => { clearTimeout(later); if (e.pointerType === 'mouse') hide(); else later = setTimeout(hide, 2000); };
  el.onpointermove = (e) => {
    const r = svg.getBoundingClientRect();
    const x = e.clientX - r.left;
    if (x < pad.l || x > pad.l + iw) return hide();
    const t = start + ((x - pad.l) / iw) * (to - start);
    let q = series[0];
    for (const s of series) { if (s.t <= t) q = s; else break; }
    const y = Y(q.p);
    cross.setAttribute('visibility', 'visible');
    cross.querySelector('line').setAttribute('x1', r1(x)); cross.querySelector('line').setAttribute('x2', r1(x));
    cross.querySelector('circle').setAttribute('cx', r1(x)); cross.querySelector('circle').setAttribute('cy', r1(y));
    tip.hidden = false;
    tip.innerHTML = `<b>${esc(fmt(q.p))}</b><span>${esc(fullTime(t))}</span>`;
    tip.style.left = `${r1(clamp(x, 70, W - pad.r - 50))}px`;
    tip.style.top = `${r1(clamp(y - 46, 2, H - 60))}px`;
  };
}
