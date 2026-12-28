// Drawing helpers for the bot's pictures (pnl-card.mjs), in the site's look: bone marble, green enamel, Commissioner,
// GFS Didot and Geist Mono (static TTF cuts in assets/fonts), the temple mark, and each token's real logo from the site's
// img/tok. Text is measured from the TTF files, so pills and headlines are sized to their words without a browser.
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const FONT_DIR = new URL('./assets/fonts/', import.meta.url);
const LOGO_DIR = new URL('../img/tok/', import.meta.url);
export const FONT_FILES = readdirSync(FONT_DIR).filter((f) => f.endsWith('.ttf')).map((f) => fileURLToPath(new URL(f, FONT_DIR)));
export const COLORS = { bone: '#f6f3e9', panel: '#fcfaf3', ink: '#143022', ink2: 'rgba(20,48,34,.8)', muted: 'rgba(20,48,34,.62)', dim: 'rgba(20,48,34,.55)', line: 'rgba(28,110,69,.28)', green: '#1c7a4b', deep: '#0d4629', loss: '#a4432c' };
export const SANS = 'Commissioner', MONO = 'Geist Mono', SERIF = 'GFS Didot';
const C = COLORS;

/* ------------------------------------------------------------------ text metrics from the TTF files */
// advance widths from each cut's cmap (format 4) and hmtx
const METRICS = new Map();
function loadMetrics(file) {
  const b = readFileSync(file);
  const n = b.readUInt16BE(4), tables = {};
  for (let i = 0; i < n; i++) { const o = 12 + i * 16; tables[b.toString('latin1', o, o + 4)] = b.readUInt32BE(o + 8); }
  const upm = b.readUInt16BE(tables.head + 18);
  const nh = b.readUInt16BE(tables.hhea + 34);
  const adv = (g) => b.readUInt16BE(tables.hmtx + 4 * Math.min(g, nh - 1));
  const cm = tables.cmap, nt = b.readUInt16BE(cm + 2);
  let sub = 0;
  for (let i = 0; i < nt; i++) {
    const pid = b.readUInt16BE(cm + 4 + i * 8), eid = b.readUInt16BE(cm + 6 + i * 8), off = b.readUInt32BE(cm + 8 + i * 8);
    if (b.readUInt16BE(cm + off) === 4 && (pid === 3 || pid === 0) && (eid === 1 || pid === 0)) { sub = cm + off; break; }
  }
  const segs = b.readUInt16BE(sub + 6) / 2, ends = sub + 14, starts = ends + segs * 2 + 2, deltas = starts + segs * 2, ranges = deltas + segs * 2;
  const glyph = (c) => {
    for (let i = 0; i < segs; i++) {
      if (b.readUInt16BE(ends + i * 2) < c) continue;
      const s = b.readUInt16BE(starts + i * 2);
      if (s > c) return 0;
      const d = b.readInt16BE(deltas + i * 2), r = b.readUInt16BE(ranges + i * 2);
      if (!r) return (c + d) & 0xffff;
      const g = b.readUInt16BE(ranges + i * 2 + r + (c - s) * 2);
      return g ? (g + d) & 0xffff : 0;
    }
    return 0;
  };
  const cache = new Map();
  return (ch) => { const c = ch.codePointAt(0); if (!cache.has(c)) cache.set(c, adv(glyph(c)) / upm); return cache.get(c); };
}
const CUTS = { [SANS]: ['Commissioner', { 400: 'Regular', 500: 'Medium', 600: 'SemiBold', 700: 'Bold' }], [MONO]: ['GeistMono', { 400: 'Regular', 500: 'Medium' }], [SERIF]: ['GFSDidot', { 400: 'Regular' }] };
const cutFile = (family, weight) => {
  const [base, names] = CUTS[family] || CUTS[SANS];
  const w = Object.keys(names).map(Number).reduce((a, b) => (Math.abs(b - weight) < Math.abs(a - weight) ? b : a));
  return fileURLToPath(new URL(`${base}-${names[w]}.ttf`, FONT_DIR));
};
/** width in px of `text` at `size` (letter-spacing ls px per character) */
export function textWidth(text, { family = SANS, weight = 400, size = 16, ls = 0 } = {}) {
  const f = cutFile(family, weight);
  if (!METRICS.has(f)) METRICS.set(f, loadMetrics(f));
  const m = METRICS.get(f), chars = [...String(text)];
  return chars.reduce((s, ch) => s + m(ch) * size, 0) + ls * chars.length;
}
/** the largest size (<= max) at which `text` fits in `width` */
export const fitSize = (text, width, opts, max, min = 24) => { let s = max; while (s > min && textWidth(text, { ...opts, size: s }) > width) s -= 2; return s; };

/* ------------------------------------------------------------------ svg helpers */
export const svgEsc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const r1 = (v) => Math.round(v * 10) / 10;
export const svgText = (x, y, s, { family = SANS, weight = 400, size = 16, fill = C.ink, anchor = 'start', ls = 0 } = {}) =>
  `<text x="${r1(x)}" y="${r1(y)}" font-family="${family}" font-weight="${weight}" font-size="${size}" fill="${fill}" text-anchor="${anchor}"${ls ? ` letter-spacing="${ls}"` : ''}>${svgEsc(s)}</text>`;
/** a rounded pill sized to its text */
export function pill(x, y, text, { tone = 'plain', size = 21, family = SANS, weight = 500, ls = 0, dot = false } = {}) {
  const tw = textWidth(text, { family, weight, size, ls }), padX = 18, h = size + 22, w = tw + padX * 2 + (dot ? 22 : 0);
  const k = { plain: ['rgba(255,255,255,.6)', C.line, C.ink, C.green], live: ['rgba(28,122,75,.14)', 'rgba(28,122,75,.4)', C.deep, C.green], solid: ['url(#enamel)', 'none', '#fffdf6', '#d9f2e3'] }[tone];
  return { w, svg: `<rect x="${r1(x)}" y="${r1(y)}" width="${r1(w)}" height="${r1(h)}" rx="${h / 2}" fill="${k[0]}" stroke="${k[1]}"/>`
    + (dot ? `<circle cx="${r1(x + padX + 5)}" cy="${r1(y + h / 2)}" r="5" fill="${k[3]}"/>` : '')
    + svgText(x + padX + (dot ? 22 : 0), y + h / 2 + size * 0.36, text, { family, weight, size, fill: k[2], ls }) };
}
/** gradients every card needs: the enamel green and the mark's */
export const DEFS = '<linearGradient id="sun" gradientUnits="userSpaceOnUse" x1="14" y1="6" x2="50" y2="58"><stop offset="0" stop-color="#2ba65a"/><stop offset=".5" stop-color="#14843f"/><stop offset="1" stop-color="#0a5f2c"/></linearGradient><radialGradient id="dome" cx=".38" cy=".3" r=".8"><stop offset="0" stop-color="#fffef6"/><stop offset=".7" stop-color="#f1ecd8"/><stop offset="1" stop-color="#d9d2b6"/></radialGradient><linearGradient id="enamel" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#2f9e66"/><stop offset=".5" stop-color="#1c7a4b"/><stop offset="1" stop-color="#0d4629"/></linearGradient><linearGradient id="bone" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fffdf6"/><stop offset="1" stop-color="#e6dfcb"/></linearGradient>';
/** the mark, a sun: ring, marble dome and 24 rays (brand/mark.svg) */
export const markAt = (x, y, size) => `<g transform="translate(${x} ${y}) scale(${size / 64})"><path d="M57.00 32.00L62.40 32.00M56.15 38.47L61.36 39.87M53.65 44.50L58.33 47.20M49.68 49.68L53.50 53.50M44.50 53.65L47.20 58.33M38.47 56.15L39.87 61.36M32.00 57.00L32.00 62.40M25.53 56.15L24.13 61.36M19.50 53.65L16.80 58.33M14.32 49.68L10.50 53.50M10.35 44.50L5.67 47.20M7.85 38.47L2.64 39.87M7.00 32.00L1.60 32.00M7.85 25.53L2.64 24.13M10.35 19.50L5.67 16.80M14.32 14.32L10.50 10.50M19.50 10.35L16.80 5.67M25.53 7.85L24.13 2.64M32.00 7.00L32.00 1.60M38.47 7.85L39.87 2.64M44.50 10.35L47.20 5.67M49.68 14.32L53.50 10.50M53.65 19.50L58.33 16.80M56.15 25.53L61.36 24.13" stroke="url(#sun)" stroke-width="2.3" fill="none"/><circle cx="32" cy="32" r="18.4" fill="none" stroke="url(#sun)" stroke-width="5.4"/><path d="M17.5 24.2a16.4 16.4 0 0 1 14-8.7" fill="none" stroke="#b9ecc9" stroke-width="1.1" stroke-linecap="round" opacity=".85"/><circle cx="32" cy="32" r="15.8" fill="url(#dome)"/></g>`;
/** a Greek key border, `n` turns of `u`*8 px from (x, y) */
export function keyStrip(x, y, n, u, color = C.green) {
  let d = '';
  for (let i = 0; i < n; i++) { const o = x + i * u * 8; d += `M${r1(o)} ${r1(y + 6 * u)}V${r1(y)}H${r1(o + 6 * u)}V${r1(y + 4 * u)}H${r1(o + 3 * u)}V${r1(y + 2.2 * u)}M${r1(o)} ${r1(y + 6 * u)}H${r1(o + 8 * u)}`; }
  return `<path d="${d}" fill="none" stroke="${color}" stroke-width="${u}" stroke-linecap="square"/>`;
}

/* ------------------------------------------------------------------ token logos */
const logoCache = new Map();
function logoHref(address) {
  const a = String(address).toLowerCase();
  if (!logoCache.has(a)) {
    let href = null;
    for (const ext of ['png', 'svg', 'webp']) {
      const f = new URL(`${a}.${ext}`, LOGO_DIR);
      if (existsSync(f)) { href = `data:image/${ext === 'svg' ? 'svg+xml' : ext};base64,${readFileSync(f).toString('base64')}`; break; }
    }
    logoCache.set(a, href);
  }
  return logoCache.get(a);
}
let clipN = 0;
/** a round token logo with a bone ring around it; initials when no logo is known */
export function tokenLogo(tok, cx, cy, size) {
  const r = size / 2, id = `lc${clipN++}`, href = logoHref(tok.a);
  const ring = `<circle cx="${cx}" cy="${cy}" r="${r + Math.max(3, size * 0.045)}" fill="${C.bone}"/>`;
  if (href) return `${ring}<clipPath id="${id}"><circle cx="${cx}" cy="${cy}" r="${r}"/></clipPath><circle cx="${cx}" cy="${cy}" r="${r}" fill="#fff"/><image href="${href}" x="${cx - r}" y="${cy - r}" width="${size}" height="${size}" clip-path="url(#${id})" preserveAspectRatio="xMidYMid slice"/>`;
  const s = String(tok.s || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 3).toUpperCase() || '?';
  return `${ring}<circle cx="${cx}" cy="${cy}" r="${r}" fill="url(#enamel)"/>${svgText(cx, cy + size * 0.13, s, { weight: 700, size: size * (s.length > 2 ? 0.3 : 0.36), fill: '#fffdf6', anchor: 'middle' })}`;
}

/** raw units -> a short decimal string, rounded to nearest: 4 decimals, 2 from 1,000 up, 4 significant digits below 1 */
export function amt(raw, d, sig = 4) {
  const v = BigInt(raw ?? 0);
  if (v === 0n) return '0';
  const base = 10n ** BigInt(d);
  const whole = v / base;
  let keep; // decimals kept
  if (whole > 0n) keep = whole >= 1000n ? 2 : 4;
  else { const z = (v % base).toString().padStart(d, '0').search(/[1-9]/); keep = Math.min(d, z + sig); }
  keep = Math.min(keep, d);
  const unit = 10n ** BigInt(d - keep);
  const r = (v + unit / 2n) / unit; // rounded, in units of 10^-keep
  const w = r / 10n ** BigInt(keep), f = (r % 10n ** BigInt(keep)).toString().padStart(keep, '0').replace(/0+$/, '');
  return w.toLocaleString('en-US') + (f ? '.' + f : '');
}
