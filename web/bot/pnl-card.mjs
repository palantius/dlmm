// The PnL card picture: 1600x900 PNG, drawn as SVG and rendered with resvg (no browser).
// A scene from the Palantius gate (assets/art/<name>.jpg) fills the card; bone marble covers its left side and carries the
// numbers: the pool with its token logos, the PnL in percent and in token Y, what went in, what came out, what it holds
// now, the wallet and the block the numbers were read at. Green when up, terracotta when down.
import { readFileSync } from 'node:fs';
import { Resvg } from '@resvg/resvg-js';
import { svgText as t, pill, tokenLogo, markAt, keyStrip, fitSize, textWidth, amt, DEFS, FONT_FILES, COLORS as C, SANS, MONO, SERIF } from './card.mjs';
import { ARTS, sym } from './pnl.mjs';

const W = 1600, H = 900, M = 72;
const artCache = new Map();
function artHref(name) {
  const n = ARTS.includes(name) ? name : ARTS[0];
  if (!artCache.has(n)) artCache.set(n, `data:image/jpeg;base64,${readFileSync(new URL(`./assets/art/${n}.jpg`, import.meta.url)).toString('base64')}`);
  return artCache.get(n);
}
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const stamp = (sec) => { const d = new Date(sec * 1000), p = (n) => String(n).padStart(2, '0'); return `${MON[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()} · ${p(d.getUTCHours())}:${p(d.getUTCMinutes())} UTC`; };
function span(fromSec, toSec) {
  const s = Math.max(0, toSec - fromSec), d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${Math.max(1, m)}m`;
}
const money = (v) => { const a = Math.abs(v); return a >= 1000 ? a.toLocaleString('en-US', { maximumFractionDigits: 2 }) : a >= 1 ? a.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : Number(a.toPrecision(3)).toString(); };

export function pnlSvg(c) {
  const up = c.pnl >= 0;
  const xs = sym(c.x), ys = sym(c.y);
  const name = `${xs} / ${ys}`;
  const pct = `${up ? '+' : '-'}${Math.abs(c.pnlPct).toFixed(2)}%`;
  const val = `${up ? '+' : '-'}${money(c.pnl)} ${ys}`;
  const tone = up ? { a: '#2f9e66', b: '#0d4629', ink: C.green } : { a: '#c4593b', b: '#7f2f1d', ink: C.loss };
  const both = (r) => `${amt(r.x, c.x.d)} ${xs}  ·  ${amt(r.y, c.y.d)} ${ys}`;
  let s = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
<defs>${DEFS}
  <linearGradient id="shade" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="${C.bone}"/><stop offset=".5" stop-color="${C.bone}" stop-opacity=".97"/><stop offset=".6" stop-color="${C.bone}" stop-opacity=".7"/><stop offset=".74" stop-color="${C.bone}" stop-opacity="0"/></linearGradient>
  <linearGradient id="pg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${tone.a}"/><stop offset="1" stop-color="${tone.b}"/></linearGradient>
</defs>
<rect width="${W}" height="${H}" fill="${C.bone}"/>
<image href="${artHref(c.art)}" x="0" y="0" width="${W}" height="${H}" preserveAspectRatio="xMidYMid slice"/>
<rect width="${W}" height="${H}" fill="url(#shade)"/>
<rect width="${W}" height="30" fill="${C.bone}"/>${keyStrip(8, 6, 50, 4)}<rect y="${H - 10}" width="${W}" height="10" fill="url(#enamel)"/>`;
  s += pill(M, 70, 'DLMM POSITION · ROBINHOOD CHAIN', { tone: 'live', family: MONO, size: 19, ls: 3, dot: true }).svg;
  const L = 62, cy = 204;
  s += tokenLogo(c.x, M + L / 2, cy, L) + tokenLogo(c.y, M + L * 1.22, cy, L);
  const nx = M + L * 1.72 + 22;
  const ns = fitSize(name, 820 - nx, { weight: 600 }, 58, 34);
  s += t(nx, cy + ns * 0.35, name, { weight: 600, size: ns, ls: -1.2 });
  let px = M;
  for (const [txt, tn] of [[`Bin step ${c.binStep}`, 'plain'], c.open ? [c.inRange ? 'In range' : 'Out of range', c.inRange ? 'live' : 'plain'] : ['Closed', 'plain'], c.firstAt ? [`${span(c.firstAt, c.blockAt)} in the pool`, 'plain'] : null].filter(Boolean)) {
    const p = pill(px, 258, txt, { tone: tn, size: 20, dot: tn === 'live' });
    s += p.svg; px += p.w + 12;
  }
  s += t(M, 378, 'PNL', { family: MONO, weight: 500, size: 21, fill: C.muted, ls: 5 });
  const ps = fitSize(pct, 760, { weight: 600, ls: -6 }, 176, 90);
  s += `<text x="${M - 4}" y="${378 + ps * 0.84}" font-family="${SANS}" font-weight="600" font-size="${ps}" letter-spacing="-6" fill="url(#pg)">${pct}</text>`;
  const vy = 378 + ps * 0.84 + 62;
  s += t(M, vy, val, { family: MONO, weight: 500, size: 34, fill: tone.ink });
  const rows = [['PUT IN', both(c.in)]];
  if (c.withdrawals) rows.push(['TOOK OUT', both(c.out)]);
  if (c.open) rows.push(['HOLDS NOW', both(c.now)]);
  let ry = vy + 70;
  for (const [k, v] of rows) {
    s += t(M, ry, k, { family: MONO, weight: 500, size: 18, fill: C.muted, ls: 3 });
    const vs = fitSize(v, 820 - 260, { weight: 500 }, 27, 18);
    s += t(M + 200, ry + 1, v, { weight: 500, size: vs, fill: C.ink });
    ry += 46;
  }
  s += t(M, 790, `${c.owner.slice(0, 6).toLowerCase()}…${c.owner.slice(-4).toLowerCase()}  ·  block ${Number(c.block).toLocaleString('en-US')}  ·  ${stamp(c.blockAt)}`, { family: MONO, size: 18, fill: C.dim });
  s += markAt(M, 814, 46) + t(M + 62, 848, 'Palantius', { family: SERIF, size: 36 });
  s += pill(M + 62 + textWidth('Palantius', { family: SERIF, size: 36 }) + 24, 816, 'palantius.app/pnl', { tone: 'solid', family: MONO, size: 20 }).svg;
  return s + '</svg>';
}

export function renderPnl(c) {
  const r = new Resvg(pnlSvg(c), { fitTo: { mode: 'original' }, font: { fontFiles: FONT_FILES, loadSystemFonts: false, defaultFontFamily: SANS } });
  return r.render().asPng();
}
