// The forum (forum.mjs): signatures, limits, reports, moderation, persistence and the seeded threads.
// Wallets are throwaway keys made here; signatures are checked with viem's verifyMessage, as the bot does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { verifyMessage } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { createForum, forumMessage } from '../forum.mjs';
import { SEED } from '../forum-seed.mjs';
import { normBody, normTitle, cardFrom, LIMITS } from '../../js/forum-msg.js';

const T0 = Date.parse('2026-12-16T10:00:00Z');
const sha = (s) => createHash('sha256').update(s, 'utf8').digest('hex');
const wallet = () => privateKeyToAccount(generatePrivateKey());
const verify = ({ address, message, signature }) => verifyMessage({ address, message, signature });

function setup(o = {}) {
  const dir = o.dir || mkdtempSync(join(tmpdir(), 'forum-'));
  const clock = { t: o.t ?? T0 };
  const f = createForum({ verify, dir, now: () => clock.t, badgeOf: o.badgeOf || (async () => ({ holder: true, rank: 7, tester: false })), canPost: o.canPost, adminKey: o.adminKey || '' });
  return { f, dir, clock, done: () => { if (!o.dir) rmSync(dir, { recursive: true, force: true }); } };
}

async function threadReq(acct, clock, o = {}) {
  const category = o.category || 'alpha', title = normTitle(o.title ?? 'A pool worth a look'), body = normBody(o.body ?? 'The NVDA/USDG pool at bin step 25 keeps its active bin busy.');
  const cover = o.cover || '', card = o.card || '';
  const issuedAt = o.issuedAt || new Date(clock.t).toISOString();
  const msg = forumMessage({ action: 'new thread', category, title, bodyHash: sha(body), cover, card, address: acct.address, issuedAt });
  const signature = await (o.signer || acct).signMessage({ message: msg });
  return { address: acct.address, issuedAt, signature, category, title: o.sendTitle ?? title, body, cover, card };
}
async function replyReq(acct, clock, thread, o = {}) {
  const body = normBody(o.body ?? 'Same here: the variable fee kicked in during the open.');
  const card = o.card || '';
  const issuedAt = new Date(clock.t).toISOString();
  const msg = forumMessage({ action: 'reply', thread, bodyHash: sha(body), card, address: acct.address, issuedAt });
  return { address: acct.address, issuedAt, signature: await acct.signMessage({ message: msg }), thread, body, card };
}
async function reportReq(acct, clock, thread, post) {
  const issuedAt = new Date(clock.t).toISOString();
  const msg = forumMessage({ action: 'report', thread, post, address: acct.address, issuedAt });
  return { address: acct.address, issuedAt, signature: await acct.signMessage({ message: msg }), thread, post };
}
const rejects = async (p, status, re) => {
  try { await p; } catch (e) { assert.equal(e.status, status, `${e.message} (status ${e.status})`); if (re) assert.match(e.message, re); return e; }
  assert.fail('expected a refusal');
};

test('seed: the team threads are created once, pinned, and survive a restart', async () => {
  const a = setup();
  const r1 = await a.f.threads({});
  assert.equal(r1.pinned.length, SEED.length);
  assert.ok(r1.pinned.every((t) => t.team && t.pinned && t.author === 'palantius'));
  assert.equal(r1.threads.length, 0);
  const b = setup({ dir: a.dir });
  const r2 = await b.f.threads({});
  assert.equal(r2.pinned.length, SEED.length, 'no second seed');
  assert.deepEqual(r2.pinned.map((t) => t.id).sort(), r1.pinned.map((t) => t.id).sort());
  const info = b.f.info();
  assert.equal(info.categories.length, 7);
  assert.equal(info.stats.members, 0);
  a.done();
});

test('posting: a signed thread and reply, badges, and what the signature covers', async () => {
  const s = setup();
  const alice = wallet(), bob = wallet();
  const r = await s.f.newThread(await threadReq(alice, s.clock, { cover: 'colonnade', card: 'abc123xyz0' }));
  assert.ok(r.ok && /^[a-z0-9]{8}$/.test(r.id));
  s.clock.t += 5_000;
  const rr = await s.f.reply(await replyReq(bob, s.clock, r.id, { body: 'Nice.\r\n\r\n\r\nMore   \nlines' }));
  assert.ok(rr.ok && /^[a-z0-9]{10}$/.test(rr.id));
  const t = await s.f.thread(r.id);
  assert.equal(t.thread.author, alice.address.toLowerCase());
  assert.equal(t.thread.cover, 'colonnade');
  assert.equal(t.thread.card, 'abc123xyz0');
  assert.equal(t.replies.length, 1);
  assert.equal(t.replies[0].body, 'Nice.\n\nMore\nlines', 'the text is stored as signed: normalized');
  assert.deepEqual(t.badges[alice.address.toLowerCase()], { holder: true, rank: 7, tester: false });
  assert.equal(t.thread.sig, undefined, 'no signature hash in answers');
  const list = await s.f.threads({ cat: 'alpha' });
  assert.equal(list.threads[0].replies, 1);
  assert.equal(s.f.info().stats.members, 2);

  // the wrong signer, a changed title and an old signature are refused
  const carol = wallet();
  await rejects(s.f.newThread(await threadReq(carol, s.clock, { signer: wallet() })), 401, /does not match/);
  await rejects(s.f.newThread(await threadReq(carol, s.clock, { sendTitle: 'A different title' })), 401);
  await rejects(s.f.newThread(await threadReq(carol, s.clock, { issuedAt: new Date(s.clock.t - 11 * 60_000).toISOString() })), 400, /too old/);
  s.done();
});

test('limits: lengths, categories, covers, cards, locked threads and the wallet check', async () => {
  const s = setup();
  const w = wallet();
  await rejects(s.f.newThread(await threadReq(w, s.clock, { title: 'abc' })), 400, /4 to 120/);
  await rejects(s.f.newThread(await threadReq(w, s.clock, { title: 'x'.repeat(121) })), 400, /4 to 120/);
  await rejects(s.f.newThread(await threadReq(w, s.clock, { body: 'x'.repeat(LIMITS.bodyMax + 1) })), 400, /limit is 4000/);
  await rejects(s.f.newThread(await threadReq(w, s.clock, { body: '   ' })), 400, /Write something/);
  await rejects(s.f.newThread(await threadReq(w, s.clock, { body: 'hi ‮evil' })), 400, /control characters/);
  await rejects(s.f.newThread(await threadReq(w, s.clock, { category: 'announcements' })), 403, /Only the Palantius team/);
  await rejects(s.f.newThread(await threadReq(w, s.clock, { category: 'nope' })), 400, /Pick a category/);
  await rejects(s.f.newThread(await threadReq(w, s.clock, { cover: 'cat' })), 400, /art set/);
  await rejects(s.f.newThread(await threadReq(w, s.clock, { card: 'ABC' })), 400, /PnL card/);
  const locked = (await s.f.threads({ cat: 'announcements' })).pinned.find((t) => t.locked);
  await rejects(s.f.reply(await replyReq(w, s.clock, locked.id)), 403, /locked/);
  s.done();

  const n = setup({ canPost: async () => 'This wallet has not been used on Robinhood Chain yet.' });
  await rejects(n.f.newThread(await threadReq(wallet(), n.clock)), 403, /not been used/);
  n.done();
});

test('rate limits: a thread every 10 minutes, a reply every 30 seconds, 30 posts a day, one use per signature', async () => {
  const s = setup();
  const w = wallet();
  const first = await s.f.newThread(await threadReq(w, s.clock));
  s.clock.t += 60_000;
  await rejects(s.f.newThread(await threadReq(w, s.clock, { title: 'Second thread' })), 429, /10 minutes/);
  s.clock.t += 10 * 60_000;
  await s.f.newThread(await threadReq(w, s.clock, { title: 'Second thread' }));
  const r1 = await replyReq(w, s.clock, first.id);
  await s.f.reply(r1);
  s.clock.t += 5_000;
  await rejects(s.f.reply(await replyReq(w, s.clock, first.id, { body: 'again' })), 429, /30 seconds/);
  s.clock.t += 31_000;
  await rejects(s.f.reply(r1), 409, /used already/);
  for (let i = 0; i < 27; i++) { s.clock.t += 31_000; await s.f.reply(await replyReq(w, s.clock, first.id, { body: `reply ${i}` })); }
  s.clock.t += 31_000;
  await rejects(s.f.reply(await replyReq(w, s.clock, first.id, { body: 'one too many' })), 429, /30 times a UTC day/);
  s.done();
});

test('reports: three wallets hide a post; a moderator unhides it for good; nobody reports team posts', async () => {
  const s = setup();
  const author = wallet();
  const { id } = await s.f.newThread(await threadReq(author, s.clock));
  await rejects(s.f.report(await reportReq(author, s.clock, id, id)), 400, /your own post/);
  for (let i = 0; i < 2; i++) assert.equal((await s.f.report(await reportReq(wallet(), s.clock, id, id))).hidden, false);
  const again = wallet();
  await s.f.report(await reportReq(again, s.clock, id, id));
  assert.equal((await s.f.threads({ cat: 'alpha' })).threads.length, 0, 'hidden from the list');
  await rejects(s.f.thread(id), 404, /hidden/);
  assert.equal((await s.f.threads({ cat: 'alpha' }, true)).threads[0].hidden, 'reports', 'moderators still see it');
  s.f.mod({ action: 'unhide', thread: id });
  for (let i = 0; i < 4; i++) await s.f.report(await reportReq(wallet(), s.clock, id, id));
  assert.equal((await s.f.threads({ cat: 'alpha' })).threads.length, 1, 'kept after a moderator looked');
  const team = (await s.f.threads({})).pinned[0];
  await rejects(s.f.report(await reportReq(wallet(), s.clock, team.id, team.id)), 403, /Team posts/);
  s.done();
});

test('HTTP: routes, the moderator key, and persistence across a restart', async () => {
  const s = setup({ adminKey: 'test-key-' + Math.random().toString(36).slice(2) });
  const srv = createServer((req, res) => { if (!s.f.handle(req, res)) { res.writeHead(404); res.end(); } });
  await new Promise((r) => srv.listen(0, r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const get = async (p, h = {}) => { const r = await fetch(base + p, { headers: h }); return { status: r.status, j: await r.json() }; };
  const post = async (p, body, h = {}) => { const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...h }, body: JSON.stringify(body) }); return { status: r.status, j: await r.json() }; };

  const info = await get('/forum/info');
  assert.equal(info.status, 200);
  assert.equal(info.j.categories.length, 7);
  const w = wallet();
  const made = await post('/forum/thread', await threadReq(w, s.clock));
  assert.equal(made.status, 200, JSON.stringify(made.j));
  const read = await get('/forum/thread/' + made.j.id);
  assert.equal(read.j.thread.title, 'A pool worth a look');
  assert.equal((await get('/forum/thread/zzzzzzzz')).status, 404);
  assert.equal((await post('/forum/thread', { nope: 1 })).status, 400);
  assert.equal((await post('/forum/mod', { action: 'check' })).status, 403, 'no key');
  assert.equal((await post('/forum/mod', { action: 'check' }, { 'x-forum-key': 'wrong' })).status, 403, 'wrong key');
  srv.close();

  // the same forum with its real key
  const k = 'k-' + Math.random().toString(36).slice(2);
  const m = setup({ dir: s.dir, adminKey: k });
  const srv2 = createServer((req, res) => { if (!m.f.handle(req, res)) { res.writeHead(404); res.end(); } });
  await new Promise((r) => srv2.listen(0, r));
  const base2 = `http://127.0.0.1:${srv2.address().port}`;
  const post2 = async (p, body, h = {}) => { const r = await fetch(base2 + p, { method: 'POST', headers: { 'content-type': 'application/json', ...h }, body: JSON.stringify(body) }); return { status: r.status, j: await r.json() }; };
  assert.equal((await post2('/forum/mod', { action: 'check' }, { 'x-forum-key': k })).status, 200);
  assert.equal((await post2('/forum/mod', { action: 'pin', thread: made.j.id }, { 'x-forum-key': k })).status, 200);
  assert.equal((await post2('/forum/mod', { action: 'lock', thread: made.j.id }, { 'x-forum-key': k })).status, 200);
  const t = await m.f.thread(made.j.id);
  assert.ok(t.thread.pinned && t.thread.locked, 'persisted across the restart, then pinned and locked');
  // a post without a signature is refused
  assert.equal((await post2('/forum/thread', { ...(await threadReq(w, m.clock)), signature: undefined })).status, 400);
  assert.equal((await post2('/forum/mod', { action: 'delete', thread: made.j.id }, { 'x-forum-key': k })).status, 200);
  await rejects(m.f.thread(made.j.id), 404);
  srv2.close();

  // no key configured: moderation is off
  const off = setup({ dir: s.dir });
  const srv3 = createServer((req, res) => { off.f.handle(req, res); });
  await new Promise((r) => srv3.listen(0, r));
  const r3 = await fetch(`http://127.0.0.1:${srv3.address().port}/forum/mod`, { method: 'POST', headers: { 'x-forum-key': k }, body: '{}' });
  assert.equal(r3.status, 404);
  srv3.close();
  s.done();
});

test('replay after a restart is refused', async () => {
  const s = setup();
  const w = wallet();
  const req = await threadReq(w, s.clock);
  await s.f.newThread(req);
  const again = setup({ dir: s.dir, t: s.clock.t + 30_000 }); // a restart, still inside the signature's 10 minutes
  await rejects(again.f.newThread(req), 409, /used already/);
  s.done();
});

test('shared helpers: card links, text normalization', () => {
  assert.equal(cardFrom(''), '');
  assert.equal(cardFrom('abc123xyz0'), 'abc123xyz0');
  assert.equal(cardFrom('https://palantius.app/pnl/abc123xyz0'), 'abc123xyz0');
  assert.equal(cardFrom('palantius.app/pnl/ABC123XYZ0?x=1'), 'abc123xyz0');
  assert.equal(cardFrom('https://palantius.app/e/pnl-abc123xyz0'), 'abc123xyz0');
  assert.equal(cardFrom('palantius.app/e/pnl-abc123xyz0.png'), 'abc123xyz0');
  assert.equal(cardFrom('pnl-abc123xyz0'), 'abc123xyz0');
  assert.equal(cardFrom('https://evil.example/pnl/abc123xyz0'), null);
  assert.equal(cardFrom('https://evil.example/e/pnl-abc123xyz0'), null);
  assert.equal(cardFrom('https://palantius.app/e/pnl-abc123xyz0.svg'), null);
  assert.equal(cardFrom('short'), null);
  assert.equal(normTitle('  a \n  b  '), 'a b');
  assert.equal(normBody('a\r\nb  \n\n\n\nc  '), 'a\nb\n\nc');
});
