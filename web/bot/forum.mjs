// The Palantius Forum (palantius.app/forum): threads and replies that wallets sign, kept by the bot and served on its public
// edge. palantius.app/api/forum/* is rewritten to the backend (vercel.json).
//
//   GET  /forum/info                      -> { categories: [{ id, name, art, blurb, team, threads, posts, lastAt }], stats }
//   GET  /forum/threads?cat=&page=        -> { pinned, threads, page, pages, total, badges }   (pinned on page 1 only)
//   GET  /forum/thread/<id>               -> { thread, replies, badges }
//   POST /forum/thread { address, issuedAt, signature, category, title, body, cover?, card? } -> { ok, id }
//   POST /forum/reply  { address, issuedAt, signature, thread, body, card? }                -> { ok, id }
//   POST /forum/report { address, issuedAt, signature, thread, post }                       -> { ok, hidden }
//   POST /forum/mod    { action, thread, post? }   header x-forum-key: FORUM_ADMIN_KEY
//                      action: check | hide | unhide | pin | unpin | lock | unlock | delete
//
// Posting is one free personal_sign of forumMessage() (js/forum-msg.js, shared with the page): the bot rebuilds the text
// from the request's fields and checks the signature, so nothing in a post can change after it was signed. A signature
// counts once, and only within 10 minutes of its issuedAt. Plain text only: the page escapes everything and links only
// a few hosts. No uploads: covers come from the Palantius art set, PnL cards by id (palantius.app/pnl/<id>).
//
// Limits per wallet: one thread every 10 minutes, one reply every 30 seconds, 30 posts a UTC day; the forum as a whole
// takes at most 40 posts a minute and 400 an hour. canPost(address) can refuse a wallet (the bot asks that it has been
// used on Robinhood Chain). Three reports from different wallets hide a post until a moderator looks; a moderator's
// unhide keeps it up for good. Announcements are for the team: the seeded posts, created once on the first start.
//
// One JSON file in the data dir (forum.json), written whole and renamed into place. Nothing here holds a key or sends
// a transaction.
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { CATEGORIES, CAT, ARTS, LIMITS, CARD_RE, THREAD_RE, POST_RE, hasBadChars, normTitle, normBody, forumMessage } from '../js/forum-msg.js';
import { SEED } from './forum-seed.mjs';

export { forumMessage };
const SIG_WINDOW_MS = 10 * 60_000;
const PAGE = 20;
const GLOBAL_MIN = 40, GLOBAL_HOUR = 400;
const BADGE_MS = 5 * 60_000, BADGE_WAIT_MS = 1500;
const lower = (a) => String(a || '').toLowerCase();
const isAddr = (a) => /^0x[0-9a-fA-F]{40}$/.test(String(a || ''));
const plain = (message, status = 400) => Object.assign(new Error(message), { plain: true, status });
const sha = (s) => createHash('sha256').update(String(s), 'utf8').digest('hex');
const ID_ABC = 'abcdefghijklmnopqrstuvwxyz0123456789';
const newId = (n) => [...randomBytes(n)].map((b) => ID_ABC[b % 36]).join('');
const day = (t) => new Date(t).toISOString().slice(0, 10);

/**
 * @param {object} o
 * @param {(a: {address: string, message: string, signature: string}) => Promise<boolean>} o.verify   signature check
 * @param {(address: string) => Promise<{holder?: boolean, rank?: number|null, tester?: boolean}>} [o.badgeOf]
 * @param {(address: string) => Promise<true|string>} [o.canPost]   true, or the reason a wallet may not post
 * @param {string} [o.adminKey]   FORUM_ADMIN_KEY: the moderators' key; empty turns /forum/mod off
 * @param {string} [o.dir]   where forum.json lives
 */
export function createForum({ verify, badgeOf = async () => ({}), canPost = async () => true, adminKey = '', dir = process.env.DATA_DIR || './data', now = () => Date.now(), log = () => {} }) {
  const FILE = join(dir, 'forum.json');
  let db = { v: 1, seeded: false, threads: {}, users: {} };
  try { db = { ...db, ...JSON.parse(readFileSync(FILE, 'utf8')) }; } catch { /* first start */ }
  const sigs = new Set();
  for (const t of Object.values(db.threads)) { if (t.sig) sigs.add(t.sig); for (const r of t.replies) if (r.sig) sigs.add(r.sig); }

  let timer = null;
  const flush = () => {
    timer = null;
    mkdirSync(dir, { recursive: true });
    writeFileSync(FILE + '.tmp', JSON.stringify(db));
    renameSync(FILE + '.tmp', FILE);
  };
  const save = () => { if (!timer) timer = setTimeout(flush, 300); };
  const saveNow = () => { if (timer) clearTimeout(timer); flush(); };

  if (!db.seeded) {
    let t = now() - SEED.length * 1000;
    for (const s of SEED) {
      t += 1000;
      const id = newId(8);
      db.threads[id] = { id, cat: s.cat, title: s.title, body: normBody(s.body), author: 'palantius', team: true, at: new Date(t).toISOString(), lastAt: new Date(t).toISOString(), cover: s.cover || null, card: null, pinned: true, locked: !!s.locked, hidden: null, kept: true, reports: [], replies: [] };
    }
    db.seeded = true;
    saveNow();
    log('forum', `seeded ${SEED.length} team threads`);
  }

  // ------------------------------------------------------------------ keys and badges
  const keyHash = adminKey ? createHash('sha256').update(adminKey).digest() : null;
  const isMod = (req) => {
    if (!keyHash) return false;
    const k = String(req.headers['x-forum-key'] || '');
    if (!k) return false;
    return timingSafeEqual(createHash('sha256').update(k).digest(), keyHash);
  };
  const badgeCache = new Map(); // address -> { at, b }
  async function badges(addresses) {
    const out = {};
    const want = [...new Set(addresses.filter(isAddr))];
    const fresh = (a) => { const c = badgeCache.get(a); return c && now() - c.at < BADGE_MS ? c.b : null; };
    const todo = want.filter((a) => !fresh(a));
    if (todo.length) {
      const all = Promise.all(todo.map((a) => badgeOf(a).then((b) => badgeCache.set(a, { at: now(), b: b || {} }), () => {})));
      await Promise.race([all, new Promise((r) => setTimeout(r, BADGE_WAIT_MS))]);
    }
    for (const a of want) { const b = fresh(a); if (b) out[a] = { holder: !!b.holder, rank: Number.isInteger(b.rank) ? b.rank : null, tester: !!b.tester }; }
    return out;
  }

  // ------------------------------------------------------------------ reading
  const visible = (p, mod) => mod || !p.hidden;
  const countPosts = (t, mod) => (visible(t, mod) ? 1 + t.replies.filter((r) => visible(r, mod)).length : 0);
  const summary = (t, mod) => ({
    id: t.id, cat: t.cat, title: t.title, author: t.author, team: !!t.team, at: t.at, lastAt: t.lastAt, cover: t.cover, card: t.card,
    pinned: !!t.pinned, locked: !!t.locked, replies: t.replies.filter((r) => visible(r, mod)).length,
    excerpt: t.body.slice(0, 220), ...(mod ? { hidden: t.hidden, reports: t.reports.length } : {}),
  });
  const byLast = (a, b) => (a.lastAt < b.lastAt ? 1 : a.lastAt > b.lastAt ? -1 : 0);

  function info(mod = false) {
    const list = Object.values(db.threads);
    const cats = CATEGORIES.map((c) => {
      const ts = list.filter((t) => t.cat === c.id && visible(t, mod));
      return { ...c, threads: ts.length, posts: ts.reduce((n, t) => n + countPosts(t, mod), 0), lastAt: ts.map((t) => t.lastAt).sort().pop() || null };
    });
    const authors = new Set();
    for (const t of list) { if (!t.team && visible(t, mod)) authors.add(t.author); for (const r of t.replies) if (visible(r, mod)) authors.add(r.author); }
    return { categories: cats, stats: { threads: cats.reduce((n, c) => n + c.threads, 0), posts: cats.reduce((n, c) => n + c.posts, 0), members: authors.size }, limits: LIMITS, mod };
  }

  async function threads({ cat = '', page = 1 } = {}, mod = false) {
    if (cat && !CAT[cat]) throw plain('No such category.', 404);
    const all = Object.values(db.threads).filter((t) => (!cat || t.cat === cat) && visible(t, mod));
    const pinned = all.filter((t) => t.pinned).sort(byLast);
    const rest = all.filter((t) => !t.pinned).sort(byLast);
    const pages = Math.max(1, Math.ceil(rest.length / PAGE));
    const p = Math.min(Math.max(1, Math.floor(Number(page) || 1)), pages);
    const items = rest.slice((p - 1) * PAGE, p * PAGE);
    const shown = [...(p === 1 ? pinned : []), ...items];
    return { pinned: p === 1 ? pinned.map((t) => summary(t, mod)) : [], threads: items.map((t) => summary(t, mod)), page: p, pages, total: rest.length, badges: await badges(shown.map((t) => t.author)) };
  }

  async function thread(id, mod = false) {
    const t = db.threads[String(id || '')];
    if (!t || !visible(t, mod)) throw plain(t ? 'This thread is hidden while a moderator looks at it.' : 'No such thread.', 404);
    const replies = t.replies.map((r) => (visible(r, mod)
      ? { id: r.id, author: r.author, at: r.at, body: r.body, card: r.card, ...(mod ? { hidden: r.hidden, reports: r.reports.length } : {}) }
      : { id: r.id, at: r.at, hidden: true }));
    const { replies: _, reports, sig, kept, ...head } = t;
    return { thread: { ...head, ...(mod ? { reports: reports.length } : {}) }, replies, badges: await badges([t.author, ...t.replies.map((r) => r.author)]) };
  }

  // ------------------------------------------------------------------ writing
  const recent = []; // times of the last posts, for the forum-wide caps
  function globalCap() {
    const t = now();
    while (recent.length && t - recent[0] > 3600e3) recent.shift();
    if (recent.filter((x) => t - x < 60e3).length >= GLOBAL_MIN || recent.length >= GLOBAL_HOUR) throw plain('The forum is busy right now. Try again in a minute.', 429);
  }
  function userCap(a, kind) {
    const u = db.users[a] || {};
    const t = now();
    if (u.d === day(t) && (u.n || 0) >= LIMITS.perDay) throw plain(`A wallet can post ${LIMITS.perDay} times a UTC day. Come back tomorrow.`, 429);
    if (kind === 'thread' && u.t && t - u.t < LIMITS.threadGapSec * 1000) throw plain(`One new thread every ${LIMITS.threadGapSec / 60} minutes per wallet. Try again in ${Math.ceil((LIMITS.threadGapSec * 1000 - (t - u.t)) / 60e3)} min.`, 429);
    if (kind === 'reply' && u.r && t - u.r < LIMITS.replyGapSec * 1000) throw plain(`One reply every ${LIMITS.replyGapSec} seconds per wallet.`, 429);
  }
  function counted(a, kind) {
    const t = now();
    const u = db.users[a] || {};
    if (u.d !== day(t)) { u.d = day(t); u.n = 0; }
    u.n = (u.n || 0) + 1;
    if (kind === 'thread') u.t = t; else u.r = t;
    db.users[a] = u;
    recent.push(t);
  }

  /** checks the time and the signature of the rebuilt message; returns the lowercase address and the signature's hash */
  async function signed(j, fields) {
    if (!isAddr(j.address)) throw plain('That is not a wallet address.');
    if (!/^0x[0-9a-fA-F]{20,}$/.test(String(j.signature || ''))) throw plain('No signature.');
    const t = Date.parse(String(j.issuedAt || ''));
    if (!Number.isFinite(t) || typeof j.issuedAt !== 'string') throw plain('The signature has no valid time.');
    if (Math.abs(now() - t) > SIG_WINDOW_MS) throw plain('The signature is too old. Sign again.');
    const message = forumMessage({ ...fields, address: j.address, issuedAt: j.issuedAt });
    const h = sha(String(j.signature).toLowerCase());
    if (sigs.has(h)) throw plain('That signature was used already. Sign again.', 409);
    let ok = false;
    try { ok = await verify({ address: j.address, message, signature: j.signature }); } catch (e) { log('forum verify', e?.message); ok = false; }
    if (!ok) throw plain('The signature does not match this wallet and post.', 401);
    return { a: lower(j.address), h };
  }
  async function mayPost(a) {
    let r = true;
    try { r = await canPost(a); } catch (e) { log('forum canPost', e?.message); throw plain('The chain could not be read just now. Try again in a minute.', 502); }
    if (r !== true) throw plain(typeof r === 'string' ? r : 'This wallet cannot post.', 403);
  }
  function text(j) {
    const body = normBody(j.body);
    if (hasBadChars(j.body)) throw plain('The text has control characters. Remove them and try again.');
    if (body.length < LIMITS.bodyMin) throw plain('Write something first.');
    if (body.length > LIMITS.bodyMax) throw plain(`The text is ${body.length} characters; the limit is ${LIMITS.bodyMax}.`);
    const card = j.card ? String(j.card) : '';
    if (card && !CARD_RE.test(card)) throw plain('That is not a PnL card id.');
    return { body, card, bodyHash: sha(body) };
  }

  async function newThread(j = {}) {
    const cat = String(j.category || '');
    if (!CAT[cat]) throw plain('Pick a category.');
    if (CAT[cat].team) throw plain('Only the Palantius team posts in Announcements. Pick another category.', 403);
    const title = normTitle(j.title);
    if (hasBadChars(j.title)) throw plain('The title has control characters.');
    if (title.length < LIMITS.titleMin || title.length > LIMITS.titleMax) throw plain(`The title needs ${LIMITS.titleMin} to ${LIMITS.titleMax} characters.`);
    const cover = j.cover ? String(j.cover) : '';
    if (cover && !ARTS.includes(cover)) throw plain('Pick a cover from the Palantius art set.');
    const { body, card, bodyHash } = text(j);
    globalCap();
    const { a, h } = await signed(j, { action: 'new thread', category: cat, title, bodyHash, cover, card });
    userCap(a, 'thread');
    await mayPost(a);
    const id = (() => { let x; do x = newId(8); while (db.threads[x]); return x; })();
    const at = new Date(now()).toISOString();
    db.threads[id] = { id, cat, title, body, author: a, team: false, at, lastAt: at, cover: cover || null, card: card || null, pinned: false, locked: false, hidden: null, kept: false, reports: [], replies: [], sig: h };
    sigs.add(h);
    counted(a, 'thread');
    saveNow();
    log('forum thread', id, cat, a);
    return { ok: true, id };
  }

  async function reply(j = {}) {
    const tid = String(j.thread || '');
    const t = THREAD_RE.test(tid) ? db.threads[tid] : null;
    if (!t || t.hidden) throw plain('No such thread.', 404);
    if (t.locked) throw plain('This thread is locked: it takes no replies.', 403);
    const { body, card, bodyHash } = text(j);
    globalCap();
    const { a, h } = await signed(j, { action: 'reply', thread: tid, bodyHash, card });
    userCap(a, 'reply');
    await mayPost(a);
    const id = newId(10);
    const at = new Date(now()).toISOString();
    t.replies.push({ id, author: a, at, body, card: card || null, hidden: null, kept: false, reports: [], sig: h });
    t.lastAt = at;
    sigs.add(h);
    counted(a, 'reply');
    saveNow();
    log('forum reply', tid, id, a);
    return { ok: true, id };
  }

  const target = (tid, pid) => {
    const t = db.threads[String(tid || '')];
    if (!t) throw plain('No such thread.', 404);
    if (!pid || pid === t.id) return { t, p: t };
    const p = t.replies.find((r) => r.id === pid);
    if (!p) throw plain('No such post.', 404);
    return { t, p };
  };

  async function report(j = {}) {
    const tid = String(j.thread || ''), pid = String(j.post || '');
    if (!THREAD_RE.test(tid) || !POST_RE.test(pid)) throw plain('No such post.', 404);
    const { p } = target(tid, pid);
    if (p.team) throw plain('Team posts cannot be reported.', 403);
    const { a } = await signed(j, { action: 'report', thread: tid, post: pid });
    if (a === p.author) throw plain('That is your own post.');
    await mayPost(a);
    if (!p.reports.includes(a)) p.reports.push(a);
    if (p.reports.length >= 3 && !p.kept && !p.hidden) { p.hidden = 'reports'; log('forum hidden after reports', tid, pid); }
    saveNow();
    return { ok: true, hidden: !!p.hidden };
  }

  function mod(j = {}) {
    const action = String(j.action || '');
    if (action === 'check') return { ok: true };
    const { t, p } = target(j.thread, j.post ? String(j.post) : '');
    const isThread = p === t;
    switch (action) {
      case 'hide': p.hidden = 'mod'; break;
      case 'unhide': p.hidden = null; p.kept = true; p.reports = []; break;
      case 'pin': case 'unpin': if (!isThread) throw plain('Pin a thread, not a reply.'); t.pinned = action === 'pin'; break;
      case 'lock': case 'unlock': if (!isThread) throw plain('Lock a thread, not a reply.'); t.locked = action === 'lock'; break;
      case 'delete':
        if (isThread) delete db.threads[t.id];
        else t.replies = t.replies.filter((r) => r !== p);
        break;
      default: throw plain('Unknown action.');
    }
    saveNow();
    log('forum mod', action, t.id, isThread ? '' : p.id);
    return { ok: true };
  }

  /** the HTTP side; true when the request was a /forum request (answered) */
  function handle(req, res) {
    const u = new URL(req.url || '/', 'http://x');
    if (!u.pathname.startsWith('/forum/')) return false;
    const send = (code, body) => {
      res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
      res.end(JSON.stringify(body));
    };
    const fail = (e) => { if (!e?.plain) log('forum error', e?.stack || e?.message); send(e?.plain ? e.status || 400 : 500, { ok: false, error: e?.plain ? e.message : 'The forum could not answer just now. Try again in a minute.' }); };
    const route = u.pathname.slice(7);
    const m = isMod(req);
    const run = (f) => { Promise.resolve().then(f).then((b) => send(200, { ok: true, ...b }), fail); return true; };
    if (req.method === 'GET' && route === 'info') return run(() => info(m));
    if (req.method === 'GET' && route === 'threads') return run(() => threads({ cat: u.searchParams.get('cat') || '', page: u.searchParams.get('page') }, m));
    if (req.method === 'GET' && route.startsWith('thread/')) return run(() => thread(route.slice(7), m));
    if (req.method === 'POST' && ['thread', 'reply', 'report', 'mod'].includes(route)) {
      if (route === 'mod' && !m) { send(keyHash ? 403 : 404, { ok: false, error: keyHash ? 'Wrong moderator key.' : 'Moderation is off.' }); return true; }
      let body = '';
      req.on('data', (c) => { body += c; if (body.length > 24_576) req.destroy(); });
      req.on('end', () => {
        let j;
        try { j = JSON.parse(body); } catch { return send(400, { ok: false, error: 'Bad request.' }); }
        if (!j || typeof j !== 'object') return send(400, { ok: false, error: 'Bad request.' });
        const f = { thread: newThread, reply, report, mod }[route];
        Promise.resolve().then(() => f(j)).then((b) => send(200, b), fail);
      });
      return true;
    }
    send(404, { ok: false, error: 'not found' });
    return true;
  }

  return { info, threads, thread, newThread, reply, report, mod, handle, saveNow, db: () => db };
}
