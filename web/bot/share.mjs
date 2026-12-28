// Share links for PnL cards: every card is kept at DATA_DIR/cards/<key>.png (+ <key>.json, the
// page's title, description and pool), and the bot's HTTP server answers
//   GET /e/<key>.png  -> the card (long cache)
//   GET /e/<key>      -> a tiny page with og/twitter tags (summary_large_image, the card as og:image) that sends people
//                        on to https://palantius.app/pool/<pair>
// palantius.app rewrites /e/* to the backend (vercel.json), so a post can carry
// https://palantius.app/e/<key> as its last link and show the card.
// Keys are [A-Za-z0-9_-] only: no dots, no slashes, so no directory listing and no path traversal; anything else is 404.
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, statSync, unlinkSync, statfsSync } from 'node:fs';
import { join } from 'node:path';

export const SITE = 'https://palantius.app';
export const KEY_RE = /^[A-Za-z0-9_-]{1,100}$/;
const PAIR_RE = /^0x[0-9a-fA-F]{40}$/;
const TO_RE = /^https:\/\/palantius\.app\/[A-Za-z0-9/?=&_.-]*$/; // where a share page may send people (our own site only)
export const cardsDir = (dataDir = process.env.DATA_DIR || './data') => join(dataDir, 'cards');
export const shareUrl = (key) => `${SITE}/e/${key}`;
export const imageUrl = (key) => `${SITE}/e/${key}.png`;

/** the page's words from a post text: description = the body (before the links), title = its first clause */
export function metaFromText(text, extra = {}) {
  const body = String(text || '').split(/\n\n/)[0].trim();
  const pair = (String(text || '').match(/\/pool\/(0x[0-9a-fA-F]{40})/) || [])[1] || null;
  const title = body.split(/[:.](\s|$)/)[0].slice(0, 90) || 'Palantius';
  return { title, description: body.slice(0, 300), pair, ...extra };
}

/** keep one card: <key>.png and <key>.json. Prunes the oldest cards only when the volume runs low on space. */
export function saveCard(key, png, meta, dir = cardsDir()) {
  if (!KEY_RE.test(key)) throw new Error(`bad card key ${key}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${key}.png`), png);
  writeFileSync(join(dir, `${key}.json`), JSON.stringify({ title: meta.title, description: meta.description, pair: PAIR_RE.test(meta.pair || '') ? meta.pair : null, to: TO_RE.test(meta.to || '') ? meta.to : null, at: new Date().toISOString() }));
  try {
    const fs = statfsSync(dir);
    if (fs.bavail * fs.bsize < 150 * 1024 * 1024) {
      const pngs = readdirSync(dir).filter((f) => f.endsWith('.png')).sort();
      for (const f of pngs.slice(0, Math.floor(pngs.length / 4))) { try { unlinkSync(join(dir, f)); unlinkSync(join(dir, f.replace(/\.png$/, '.json'))); } catch {} }
    }
  } catch {}
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** the share page for one card */
export function sharePage(key, meta) {
  const to = TO_RE.test(meta.to || '') ? meta.to : PAIR_RE.test(meta.pair || '') ? `${SITE}/pool/${meta.pair}` : SITE;
  const t = esc(meta.title || 'Palantius'), d = esc(meta.description || ''), img = esc(imageUrl(key)), url = esc(shareUrl(key));
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<title>${t}</title>
<meta name="description" content="${d}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Palantius">
<meta property="og:url" content="${url}">
<meta property="og:title" content="${t}">
<meta property="og:description" content="${d}">
<meta property="og:image" content="${img}">
<meta property="og:image:type" content="image/png">
<meta property="og:image:width" content="1600">
<meta property="og:image:height" content="900">
<meta name="twitter:card" content="summary_large_image">

<meta name="twitter:title" content="${t}">
<meta name="twitter:description" content="${d}">
<meta name="twitter:image" content="${img}">
<meta http-equiv="refresh" content="0; url=${esc(to)}">
<link rel="canonical" href="${esc(to)}">
</head><body style="background:#0d0d13;color:#e8e6e3;font:16px system-ui,sans-serif;padding:40px">
<p>${d}</p>
<p><a href="${esc(to)}" style="color:#f54b00">Open on Palantius</a></p>
</body></html>
`;
}

/**
 * Answers /e/<key> and /e/<key>.png from `dir`. -> true when the request was a /e/ request (answered, 404 included),
 * false for any other path (the caller answers it).
 */
export function serveShare(req, res, dir = cardsDir()) {
  const path = String(req.url || '').split('?')[0];
  if (!path.startsWith('/e/') && path !== '/e') return false;
  const m = path.match(/^\/e\/([A-Za-z0-9_-]{1,100})(\.png)?$/);
  const head = req.method === 'HEAD';
  const notFound = () => { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=60' }); res.end(head ? undefined : 'not found'); return true; };
  if (!m || !['GET', 'HEAD'].includes(req.method)) return notFound();
  const key = m[1];
  const png = join(dir, `${key}.png`), meta = join(dir, `${key}.json`);
  if (!existsSync(png)) return notFound();
  if (m[2]) {
    const size = statSync(png).size;
    res.writeHead(200, { 'content-type': 'image/png', 'content-length': size, 'cache-control': 'public, max-age=31536000, immutable', 'x-content-type-options': 'nosniff' });
    res.end(head ? undefined : readFileSync(png));
    return true;
  }
  let info = {};
  try { info = JSON.parse(readFileSync(meta, 'utf8')); } catch {}
  const html = sharePage(key, info);
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': Buffer.byteLength(html), 'cache-control': 'public, max-age=300' });
  res.end(head ? undefined : html);
  return true;
}
