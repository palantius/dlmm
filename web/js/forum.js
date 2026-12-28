// The Palantius Forum (/forum): categories, threads and replies that wallets sign. The bot keeps them (bot/forum.mjs);
// palantius.app/api/forum/* reaches it (vercel.json). Routes live in the hash: #/ (home), #/c/<category>[/<page>],
// #/t/<thread>, #/new[/<category>]. Moderators open /forum#k=<key>: the key stays in this tab (sessionStorage) and is
// sent as x-forum-key. Every text is escaped; only a few hosts become links.
import { connectWallet, wallet, toast } from './shell.js';
import { $, esc, short } from './util.js';
import { CATEGORIES, CAT, ARTS, ART_NAMES, LIMITS, forumMessage, normTitle, normBody, cardFrom, avatarOf } from './forum-msg.js';

const API = '/api/forum';
const ART = (id, size) => `/img/art/forum/${ARTS.includes(id) ? id : 'sun'}-${size}.webp`;
const EXPLORER = 'https://robinhoodchain.blockscout.com/address/';
const PNL_PAGE = '/pnl'; // where PnL cards are made
const view = $('#fr-view');
const hero = $('#fr-hero');
let INFO = null;
let RULES = null; // the rules thread's id, once known
let MOD = false;
let rendering = 0;

// ------------------------------------------------------------------ the moderator key (from #k=..., this tab only)
/** takes a key from #k=... into sessionStorage and out of the address bar; true when there was one */
function takeKey() {
  const m = /^#k=([^&]+)/.exec(location.hash);
  if (!m) return false;
  sessionStorage.setItem('forum.k', decodeURIComponent(m[1]));
  history.replaceState(null, '', location.pathname + '#/');
  return true;
}
const modKeyNow = () => sessionStorage.getItem('forum.k') || '';
async function checkKey() {
  if (!modKeyNow()) return;
  try { await api('/mod', { method: 'POST', body: { action: 'check' } }); MOD = true; toast('Moderator tools on'); } catch { MOD = false; sessionStorage.removeItem('forum.k'); toast('That moderator key does not work.'); }
}

async function api(path, { method = 'GET', body } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (modKeyNow()) headers['x-forum-key'] = modKeyNow();
  const r = await fetch(API + path, { method, headers, body: body ? JSON.stringify(body) : undefined, cache: 'no-store' });
  let j = null;
  try { j = await r.json(); } catch { /* not JSON */ }
  if (!j) throw new Error('The forum is not open yet, or is not answering. Pools, positions and swaps do not need it.');
  if (!j.ok) throw Object.assign(new Error(j.error || 'Something went wrong.'), { status: r.status });
  return j;
}

// ------------------------------------------------------------------ text
const HOSTS = new Set(['palantius.app', 'x.com', 'twitter.com', 'github.com', 'robinhoodchain.blockscout.com']);
const URL_RE = /(?:https?:\/\/)?(?:www\.)?((?:[a-z0-9-]+\.)+[a-z]{2,})(\/[^\s<>"'`]*)?/gi;
/** one line of plain text -> HTML: escaped, with links only to the allowed hosts */
function linkify(line) {
  let out = '', last = 0;
  for (const m of line.matchAll(URL_RE)) {
    const before = m.index > 0 ? line[m.index - 1] : '';
    if (/[a-z0-9@._-]/i.test(before)) continue;
    const host = m[1].toLowerCase();
    let path = m[2] || '';
    const trail = /[.,;:!?)\]]+$/.exec(path);
    if (trail) path = path.slice(0, -trail[0].length);
    const ok = HOSTS.has(host) || (host === 't.me' && /^\/palantius_bot(?:[/?#]|$)/i.test(path));
    if (!ok) continue;
    const text = m[0].slice(0, m[0].length - (trail ? trail[0].length : 0));
    out += esc(line.slice(last, m.index)) + `<a href="https://${esc(host + path)}" target="_blank" rel="nofollow ugc noopener">${esc(text)}</a>`;
    last = m.index + text.length;
  }
  return out + esc(line.slice(last));
}
/** a post's text -> paragraphs, "- " lists and line breaks */
function rich(text) {
  return String(text || '').split(/\n{2,}/).map((block) => {
    const lines = block.split('\n');
    if (lines.every((l) => /^- /.test(l))) return `<ul>${lines.map((l) => `<li>${linkify(l.slice(2))}</li>`).join('')}</ul>`;
    const head = [];
    while (lines.length && !/^- /.test(lines[0])) head.push(lines.shift());
    const p = head.length ? `<p>${head.map(linkify).join('<br>')}</p>` : '';
    return p + (lines.length ? `<ul>${lines.map((l) => `<li>${linkify(l.replace(/^- /, ''))}</li>`).join('')}</ul>` : '');
  }).join('');
}

const utc = (iso) => { const d = new Date(iso); return `${d.toLocaleString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })}, ${d.toISOString().slice(11, 16)} UTC`; };
function ago(iso) {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 30 * 86400) return `${Math.floor(s / 86400)} d ago`;
  return utc(iso);
}
const when = (iso) => `<time datetime="${esc(iso)}" title="${esc(utc(iso))}">${esc(ago(iso))}</time>`;

// ------------------------------------------------------------------ people
function badgeHtml(author, team, badges) {
  if (team) return '<span class="fr-b team">Palantius team</span>';
  return badges?.[author]?.rank <= 50 ? '<span class="fr-b top">Top 50</span>' : '';
}
function avatar(author, team) {
  return team
    ? '<img class="fr-av team" src="/icon-192.png?v=2" alt="" width="40" height="40" loading="lazy">'
    : `<img class="fr-av" src="${ART(avatarOf(author), 'face')}" alt="" width="40" height="40" loading="lazy">`;
}
function who(author, team, badges) {
  const name = team ? '<b>Palantius</b>' : `<a class="mono" href="${EXPLORER}${esc(author)}" target="_blank" rel="noopener" title="${esc(author)}">${esc(short(author))}</a>`;
  return `${name}${badgeHtml(author, team, badges)}`;
}

// ------------------------------------------------------------------ pieces
const catOf = (id) => CAT[id] || CATEGORIES[CATEGORIES.length - 1];
function cardEmbed(id) {
  if (!id) return '';
  return `<a class="fr-card" href="https://palantius.app/e/pnl-${esc(id)}" target="_blank" rel="noopener"><img src="/e/pnl-${esc(id)}.png" alt="PnL card" width="1600" height="900" loading="lazy" data-card="${esc(id)}"><span class="fr-card-l"><i aria-hidden="true"></i>From the chain<small class="mono">PnL card ${esc(id)}</small></span></a>`;
}
addEventListener('error', (e) => {
  const img = e.target;
  if (img?.tagName === 'IMG' && img.dataset.card) img.replaceWith(Object.assign(document.createElement('span'), { className: 'fr-card-miss', textContent: 'The card picture did not load. Open the card on palantius.app.' }));
}, true);

function row(t, badges) {
  const c = catOf(t.cat);
  const pills = [t.pinned && '<span class="fr-p pin">Pinned</span>', t.locked && '<span class="fr-p">Locked</span>', t.card && '<span class="fr-p card">PnL card</span>', t.hidden && `<span class="fr-p bad">Hidden${t.hidden === 'reports' ? ' after reports' : ''}</span>`].filter(Boolean).join('');
  return `<a class="fr-row" href="#/t/${esc(t.id)}" data-cat="${esc(c.id)}">
    <img class="fr-thumb" src="${ART(t.cover || c.art, 'thumb')}" alt="" width="480" height="360" loading="lazy">
    <span class="fr-row-in">
      <span class="fr-row-top"><span class="fr-chip" data-cat="${esc(c.id)}">${esc(c.name)}</span>${pills}</span>
      <b class="fr-title">${esc(t.title)}</b>
      <span class="fr-ex">${esc(t.excerpt.replace(/\s+/g, ' ').slice(0, 160))}${t.excerpt.length > 160 ? '...' : ''}</span>
      <span class="fr-meta">${avatar(t.author, t.team)}<span class="fr-who">${t.team ? '<b>Palantius</b>' : `<span class="mono">${esc(short(t.author))}</span>`}${badgeHtml(t.author, t.team, badges)}</span><span>${t.replies} ${t.replies === 1 ? 'reply' : 'replies'}</span><span>${when(t.lastAt)}</span></span>
    </span>
  </a>`;
}
const pager = (base, page, pages) => (pages > 1 ? `<nav class="fr-pager" aria-label="Pages">${page > 1 ? `<a class="btn btn-ghost btn-sm" href="${base}/${page - 1}">Newer</a>` : ''}<span class="mono dim">Page ${page} of ${pages}</span>${page < pages ? `<a class="btn btn-ghost btn-sm" href="${base}/${page + 1}">Older</a>` : ''}</nav>` : '');

// ------------------------------------------------------------------ views
async function home(token) {
  const [info, list] = await Promise.all([loadInfo(), api('/threads?cat=&page=1')]);
  if (token !== rendering) return;
  const start = list.pinned.filter((t) => t.team).sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)); // reading order
  const latest = list.threads;
  view.innerHTML = `
    <section class="fr-sec">
      <h2 class="fr-h">Start here</h2>
      <div class="fr-start">${start.map((t) => `<a class="fr-st" href="#/t/${esc(t.id)}"><img src="${ART(t.cover || catOf(t.cat).art, 'card')}" alt="" width="640" height="360" loading="lazy"><span><b>${esc(t.title)}</b><small>${esc(catOf(t.cat).name)}</small></span></a>`).join('')}</div>
    </section>
    <section class="fr-sec">
      <h2 class="fr-h">Categories</h2>
      <div class="fr-cats">${info.categories.map((c) => `<a class="fr-cat" href="#/c/${esc(c.id)}" data-cat="${esc(c.id)}">
        <img src="${ART(c.art, 'card')}" alt="" width="640" height="360" loading="lazy">
        <span class="fr-cat-in"><b>${esc(c.name)}</b><span>${esc(c.blurb)}</span><small class="mono">${c.threads} ${c.threads === 1 ? 'thread' : 'threads'} · ${c.posts} ${c.posts === 1 ? 'post' : 'posts'}${c.lastAt ? ` · ${esc(ago(c.lastAt))}` : ''}</small></span>
      </a>`).join('')}</div>
    </section>
    <section class="fr-sec">
      <div class="fr-h-row"><h2 class="fr-h">Latest threads</h2><a class="btn btn-fire btn-sm" href="#/new">New post</a></div>
      ${latest.length ? `<div class="fr-list">${latest.map((t) => row(t, list.badges)).join('')}</div>${pager('#/c/all', list.page, list.pages)}` : `<div class="fr-empty panel"><img src="${ART('cypress', 'thumb')}" alt="" width="480" height="360" loading="lazy"><div><b>The first community thread is yours.</b><p>Share a pool you like, a range that worked, or a PnL card. One free signature, no transaction.</p><a class="btn btn-fire btn-sm" href="#/new">Start a thread</a></div></div>`}
    </section>`;
}

async function category(token, id, page) {
  const all = id === 'all';
  if (!all && !CAT[id]) { view.innerHTML = '<p class="callout">No such category. <a href="#/">Back to the forum</a></p>'; return; }
  const c = all ? { id: 'all', name: 'All threads', art: 'colonnade', blurb: 'Every category, newest activity first.' } : CAT[id];
  const list = await api(`/threads?cat=${all ? '' : encodeURIComponent(id)}&page=${page}`);
  if (token !== rendering) return;
  view.innerHTML = `
    <nav class="fr-crumbs"><a href="#/">Forum</a><span>/</span><span>${esc(c.name)}</span></nav>
    <header class="fr-banner" data-cat="${esc(c.id)}">
      <img src="${ART(c.art, 'wide')}" alt="" width="1200" height="675">
      <div><h1>${esc(c.name)}</h1><p>${esc(c.blurb)}</p>${c.team ? '<span class="fr-p">Team only</span>' : `<a class="btn btn-fire btn-sm" href="#/new/${all ? '' : esc(c.id)}">New post${all ? '' : ` in ${esc(c.name)}`}</a>`}</div>
    </header>
    ${list.pinned.length || list.threads.length ? `<div class="fr-list">${[...list.pinned, ...list.threads].map((t) => row(t, list.badges)).join('')}</div>${pager(`#/c/${c.id}`, list.page, list.pages)}` : `<div class="fr-empty panel"><img src="${ART(c.art, 'thumb')}" alt="" width="480" height="360" loading="lazy"><div><b>No threads here yet.</b><p>Be the first: one free signature, no transaction.</p><a class="btn btn-fire btn-sm" href="#/new/${esc(c.id)}">Start a thread</a></div></div>`}`;
}

function post(p, t, badges, opening) {
  const me = (wallet.state().account || '').toLowerCase();
  const mine = me && me === p.author;
  const tools = [];
  if (!p.team && !mine && !p.hidden) tools.push(`<button type="button" class="fr-link" data-act="report" data-post="${esc(p.id)}">Report</button>`);
  if (MOD) {
    tools.push(`<button type="button" class="fr-link mod" data-mod="${p.hidden ? 'unhide' : 'hide'}" data-post="${esc(p.id)}">${p.hidden ? 'Unhide' : 'Hide'}</button>`);
    tools.push(`<button type="button" class="fr-link mod bad" data-mod="delete" data-post="${esc(p.id)}">Delete</button>`);
    if (p.reports) tools.push(`<span class="fr-p bad">${p.reports} reports</span>`);
  }
  return `<article class="fr-post${opening ? ' open' : ''}${p.hidden ? ' hid' : ''}" id="p-${esc(p.id)}">
    ${avatar(p.author, p.team)}
    <div class="fr-post-in">
      <div class="fr-post-head"><span class="fr-who">${who(p.author, p.team, badges)}</span>${p.hidden ? `<span class="fr-p bad">Hidden${p.hidden === 'reports' ? ' after reports' : ''}</span>` : ''}<span class="dim">${when(p.at)}</span></div>
      <div class="fr-body">${rich(p.body)}</div>
      ${cardEmbed(p.card)}
      ${tools.length ? `<div class="fr-tools">${tools.join('')}</div>` : ''}
    </div>
  </article>`;
}

async function threadView(token, id) {
  const j = await api(`/thread/${encodeURIComponent(id)}`);
  if (token !== rendering) return;
  const t = j.thread, c = catOf(t.cat);
  const replies = j.replies.map((r) => (r.body === undefined
    ? `<article class="fr-post hid"><img class="fr-av" src="${ART('pillar', 'face')}" alt="" width="40" height="40"><div class="fr-post-in"><div class="fr-body dim"><p>This reply is hidden while a moderator looks at it.</p></div></div></article>`
    : post(r, t, j.badges, false))).join('');
  const modBar = MOD ? `<div class="fr-modbar"><span class="mono">Moderator</span>
    <button type="button" class="btn btn-ghost btn-sm" data-mod="${t.pinned ? 'unpin' : 'pin'}" data-post="${esc(t.id)}">${t.pinned ? 'Unpin' : 'Pin'}</button>
    <button type="button" class="btn btn-ghost btn-sm" data-mod="${t.locked ? 'unlock' : 'lock'}" data-post="${esc(t.id)}">${t.locked ? 'Unlock' : 'Lock'}</button></div>` : '';
  view.innerHTML = `
    <nav class="fr-crumbs"><a href="#/">Forum</a><span>/</span><a href="#/c/${esc(c.id)}">${esc(c.name)}</a></nav>
    <header class="fr-banner thread" data-cat="${esc(c.id)}">
      <img src="${ART(t.cover || c.art, 'wide')}" alt="" width="1200" height="675">
      <div><span class="fr-chip" data-cat="${esc(c.id)}">${esc(c.name)}</span>${t.pinned ? '<span class="fr-p pin">Pinned</span>' : ''}${t.locked ? '<span class="fr-p">Locked</span>' : ''}<h1>${esc(t.title)}</h1></div>
    </header>
    ${modBar}
    <div class="fr-tgrid">
      <div class="fr-thread" data-thread="${esc(t.id)}">
        ${post(t, t, j.badges, true)}
        ${j.replies.length ? `<h2 class="fr-h small">${j.replies.length} ${j.replies.length === 1 ? 'reply' : 'replies'}</h2>${replies}` : ''}
        ${t.locked ? '<p class="fr-note">This thread is locked: it takes no replies.</p>' : replyBox(t.id)}
      </div>
      <aside class="fr-side">
        <a class="fr-side-cat" href="#/c/${esc(c.id)}" data-cat="${esc(c.id)}"><img src="${ART(c.art, 'card')}" alt="" width="640" height="360" loading="lazy"><span><b>${esc(c.name)}</b><small>${esc(c.blurb)}</small></span></a>
        <div class="fr-side-box panel"><b>Show a position</b><p>Make a PnL card read from the chain, then paste its link into a thread or a reply.</p><a class="btn btn-ghost btn-sm" href="${PNL_PAGE}">Make a PnL card</a></div>
        <div class="fr-side-box panel"><b>House rules</b><p>Be kind, no scams, no financial advice. Posting is one free signature: no transaction.</p><a href="${RULES ? '#/t/' + esc(RULES) : '#/c/announcements'}">Read the rules</a></div>
      </aside>
    </div>`;
  wireReply(t.id);
}

function replyBox(tid) {
  const d = JSON.parse(localStorage.getItem('forum.reply.' + tid) || '{}');
  return `<form class="fr-form panel" id="fr-reply" autocomplete="off">
    <label class="fr-lab" for="fr-rb">Your reply</label>
    <textarea id="fr-rb" maxlength="${LIMITS.bodyMax + 200}" rows="5" placeholder="Plain text. Links to palantius.app, x.com, github.com and the explorer open as links.">${esc(d.body || '')}</textarea>
    <div class="fr-form-row"><input id="fr-rc" type="text" inputmode="url" placeholder="PnL card (optional): palantius.app/e/pnl-..." value="${esc(d.card || '')}"><span class="mono dim" id="fr-rn"></span></div>
    <div class="fr-form-row"><p class="dim fr-free">One free signature: no transaction, no funds move.</p><button class="btn btn-fire" type="submit" id="fr-rs">${wallet.state().account ? 'Sign and reply' : 'Connect wallet to reply'}</button></div>
  </form>`;
}

function wireReply(tid) {
  const f = $('#fr-reply');
  if (!f) return;
  const body = $('#fr-rb'), card = $('#fr-rc'), n = $('#fr-rn');
  const keep = () => { localStorage.setItem('forum.reply.' + tid, JSON.stringify({ body: body.value, card: card.value })); n.textContent = `${normBody(body.value).length} / ${LIMITS.bodyMax}`; };
  body.addEventListener('input', keep); card.addEventListener('input', keep); keep();
  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('#fr-rs');
    if (!wallet.state().account) { await connectWallet(); btn.textContent = wallet.state().account ? 'Sign and reply' : 'Connect wallet to reply'; return; }
    const text = normBody(body.value);
    if (!text) { toast('Write something first.'); return; }
    if (text.length > LIMITS.bodyMax) { toast(`The limit is ${LIMITS.bodyMax} characters.`); return; }
    const c = cardFrom(card.value);
    if (c === null) { toast('That is not a PnL card link. Card links look like palantius.app/e/pnl-...'); return; }
    btn.disabled = true;
    try {
      await send('/reply', { action: 'reply', thread: tid, body: text, card: c });
      localStorage.removeItem('forum.reply.' + tid);
      toast('Reply posted');
      route(true);
    } catch (err) { toast(err.message || String(err)); } finally { btn.disabled = false; }
  });
}

/** signs the action's message with the connected wallet and posts it */
async function send(path, f) {
  const address = wallet.state().account;
  if (!address) throw new Error('Connect a wallet first.');
  const issuedAt = new Date().toISOString();
  const bodyHash = f.body !== undefined ? await sha256(f.body) : undefined;
  const message = forumMessage({ ...f, bodyHash, address, issuedAt });
  let signature;
  try { signature = await wallet.signMessage(message); } catch (e) { throw new Error(e?.code === 4001 ? 'Signature cancelled.' : e?.message || String(e)); }
  const { action, ...rest } = f;
  return api(path, { method: 'POST', body: { ...rest, address, issuedAt, signature } });
}
async function sha256(s) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

function newPost(token, preset) {
  const d = JSON.parse(localStorage.getItem('forum.draft') || '{}');
  const cat = CAT[preset] && !CAT[preset].team ? preset : CAT[d.category] && !CAT[d.category].team ? d.category : 'lounge';
  const open = CATEGORIES.filter((c) => !c.team);
  view.innerHTML = `
    <nav class="fr-crumbs"><a href="#/">Forum</a><span>/</span><span>New post</span></nav>
    <form class="fr-form fr-new panel" id="fr-new" autocomplete="off">
      <h1>New post</h1>
      <fieldset class="fr-pick-cat"><legend class="fr-lab">Category</legend>
        ${open.map((c) => `<label class="fr-cc" data-cat="${esc(c.id)}"><input type="radio" name="cat" value="${esc(c.id)}"${c.id === cat ? ' checked' : ''}><img src="${ART(c.art, 'face')}" alt="" width="40" height="40"><span>${esc(c.name)}</span></label>`).join('')}
      </fieldset>
      <label class="fr-lab" for="fr-t">Title</label>
      <input id="fr-t" type="text" maxlength="${LIMITS.titleMax + 40}" placeholder="What is it about?" value="${esc(d.title || '')}">
      <span class="mono dim fr-count" id="fr-tn"></span>
      <label class="fr-lab" for="fr-b">Text</label>
      <textarea id="fr-b" rows="9" maxlength="${LIMITS.bodyMax + 200}" placeholder="Plain text. Blank lines make paragraphs, lines that start with '- ' make a list. Links to palantius.app, x.com, github.com and the explorer open as links.">${esc(d.body || '')}</textarea>
      <span class="mono dim fr-count" id="fr-bn"></span>
      <fieldset class="fr-pick-art"><legend class="fr-lab">Cover <span class="dim">(optional, from the Palantius art set)</span></legend>
        <label class="fr-art none"><input type="radio" name="cover" value=""${!d.cover ? ' checked' : ''}><span>Category art</span></label>
        ${ARTS.map((a) => `<label class="fr-art"><input type="radio" name="cover" value="${a}"${d.cover === a ? ' checked' : ''}><img src="${ART(a, 'thumb')}" alt="${esc(ART_NAMES[a])}" width="480" height="360" loading="lazy"><span>${esc(ART_NAMES[a])}</span></label>`).join('')}
      </fieldset>
      <label class="fr-lab" for="fr-c">PnL card <span class="dim">(optional)</span></label>
      <input id="fr-c" type="text" inputmode="url" placeholder="Paste a card link: palantius.app/e/pnl-..." value="${esc(d.card || '')}">
      <div class="fr-form-row end"><p class="dim fr-free">Posting is one free signature. It sends no transaction and moves no funds. Read the <a href="#/c/announcements">rules</a> first.</p><button class="btn btn-fire btn-glow" type="submit" id="fr-s">${wallet.state().account ? 'Sign and post' : 'Connect wallet to post'}</button></div>
    </form>`;
  const f = $('#fr-new'), title = $('#fr-t'), body = $('#fr-b'), card = $('#fr-c');
  const read = () => ({ category: f.cat.value, title: title.value, body: body.value, cover: f.cover.value, card: card.value });
  const keep = () => {
    localStorage.setItem('forum.draft', JSON.stringify(read()));
    $('#fr-tn').textContent = `${normTitle(title.value).length} / ${LIMITS.titleMax}`;
    $('#fr-bn').textContent = `${normBody(body.value).length} / ${LIMITS.bodyMax}`;
  };
  f.addEventListener('input', keep); f.addEventListener('change', keep); keep();
  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('#fr-s');
    if (!wallet.state().account) { await connectWallet(); btn.textContent = wallet.state().account ? 'Sign and post' : 'Connect wallet to post'; return; }
    const v = read();
    const t = normTitle(v.title), b = normBody(v.body), c = cardFrom(v.card);
    if (t.length < LIMITS.titleMin || t.length > LIMITS.titleMax) { toast(`The title needs ${LIMITS.titleMin} to ${LIMITS.titleMax} characters.`); return; }
    if (!b) { toast('Write something first.'); return; }
    if (b.length > LIMITS.bodyMax) { toast(`The limit is ${LIMITS.bodyMax} characters.`); return; }
    if (c === null) { toast('That is not a PnL card link. Card links look like palantius.app/e/pnl-...'); return; }
    btn.disabled = true;
    try {
      const r = await send('/thread', { action: 'new thread', category: v.category, title: t, body: b, cover: v.cover, card: c });
      localStorage.removeItem('forum.draft');
      INFO = null;
      toast('Posted');
      location.hash = '#/t/' + r.id;
    } catch (err) { toast(err.message || String(err)); } finally { btn.disabled = false; }
  });
}

// ------------------------------------------------------------------ actions on posts (report, moderation)
view.addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-act], button[data-mod]');
  if (!b) return;
  const tid = view.querySelector('[data-thread]')?.dataset.thread || b.dataset.post;
  try {
    if (b.dataset.act === 'report') {
      if (!wallet.state().account) { await connectWallet(); if (!wallet.state().account) return; }
      if (!confirm('Report this post to the moderators? It takes one free signature.')) return;
      const r = await send('/report', { action: 'report', thread: tid, post: b.dataset.post });
      toast(r.hidden ? 'Reported. The post is hidden until a moderator looks.' : 'Reported. Thanks.');
    } else {
      const act = b.dataset.mod;
      if (act === 'delete' && !confirm('Delete this post for good?')) return;
      const isThread = b.dataset.post === tid;
      await api('/mod', { method: 'POST', body: { action: act, thread: tid, ...(isThread ? {} : { post: b.dataset.post }) } });
      toast(`Done: ${act}`);
      INFO = null;
      if (act === 'delete' && isThread) { location.hash = '#/'; return; }
    }
    route(true);
  } catch (err) { toast(err.message || String(err)); }
});

// ------------------------------------------------------------------ routing
async function loadInfo() {
  if (!INFO) {
    INFO = await api('/info');
    const s = INFO.stats;
    $('#fr-stats').textContent = `${s.threads} ${s.threads === 1 ? 'thread' : 'threads'} · ${s.posts} ${s.posts === 1 ? 'post' : 'posts'}${s.members ? ` · ${s.members} ${s.members === 1 ? 'member has' : 'members have'} posted` : ''}`;
  }
  return INFO;
}

async function route(keepScroll = false) {
  const token = ++rendering;
  const h = location.hash.replace(/^#\/?/, '');
  const [kind, a, b] = h.split('/');
  hero.hidden = !!kind;
  if (!keepScroll) scrollTo({ top: kind ? 0 : scrollY, behavior: 'instant' });
  try {
    if (!kind) await home(token);
    else if (kind === 'c') await category(token, a, Math.max(1, Number(b) || 1));
    else if (kind === 't' && a) await threadView(token, a);
    else if (kind === 'new') newPost(token, a);
    else await home(token);
    document.title = (kind === 't' ? (view.querySelector('h1')?.textContent || 'Thread') + ' | ' : kind === 'c' ? (view.querySelector('h1')?.textContent || 'Forum') + ' | ' : kind === 'new' ? 'New post | ' : '') + 'Palantius Forum';
  } catch (err) {
    if (token !== rendering) return;
    view.innerHTML = `<div class="callout fr-err"><p>${esc(err.message || String(err))}</p><p><a href="#/">Back to the forum</a></p></div>`;
  }
}

addEventListener('hashchange', async () => { if (takeKey()) await checkKey(); route(); });
wallet.onChange(() => { const k = location.hash.replace(/^#\/?/, '').split('/')[0]; if (k === 't' || k === 'new') route(true); });
(async () => {
  takeKey();
  await checkKey();
  await route(true);
  try { const rules = (await api('/threads?cat=announcements&page=1')).pinned.find((t) => /rules/i.test(t.title)); if (rules) { RULES = rules.id; $('#fr-rules').href = '#/t/' + rules.id; } } catch { /* the link stays on Announcements */ }
})();
