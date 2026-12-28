// PnL cards (/pnl): pick a wallet, one of its Palantius positions and an artwork; the bot reads the position from the
// chain, draws the card and keeps it (bot/pnl.mjs, reached through /api/pnl/* in vercel.json). A made card lives at
// palantius.app/e/pnl-<id> (its share page, with the card as og:image) and palantius.app/e/pnl-<id>.png. Opening this
// page with ?c=<id> shows that card first.
import { connectWallet, wallet, toast } from './shell.js';
import { $, esc, short, pairImg } from './util.js';
import { BY_ADDR, ETH } from './tokens.js';
import { deployments } from './config.js';

const API = '/api/pnl';
const WETH = '0x0bd7d308f8e1639fab988df18a8011f41eacad73';
const ARTS = [['gate', 'The gate'], ['sun', 'Sun shield'], ['doors', 'Open doors'], ['cypress', 'Cypress way'], ['pillar', 'Fire bowl'], ['colonnade', 'Colonnade'], ['stair', 'The stair'], ['peaks', 'The peaks']];
const ADDR = /^0x[0-9a-fA-F]{40}$/;
let owner = null, list = [], pair = null, art = ARTS[0][0], card = null, busy = false;

const tok = (t) => (String(t.a).toLowerCase() === WETH ? ETH : BY_ADDR[String(t.a).toLowerCase()] || { a: t.a, s: t.s, logo: '' });
const sym = (t) => (String(t.a).toLowerCase() === WETH ? 'ETH' : t.s);
const name = (p) => `${sym(p.x)} / ${sym(p.y)}`;
const pct = (v) => `${v >= 0 ? '+' : '-'}${Math.abs(v).toFixed(2)}%`;
function amount(raw, d) {
  const v = Number(raw) / 10 ** d;
  if (!v) return '0';
  if (v >= 1000) return v.toLocaleString('en-US', { maximumFractionDigits: 2 });
  if (v >= 1) return v.toLocaleString('en-US', { maximumFractionDigits: 4 });
  return String(Number(v.toPrecision(4)));
}
const shareUrl = (id) => `https://palantius.app/e/pnl-${id}`;
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const stamp = (sec) => { const d = new Date(sec * 1000), p = (n) => String(n).padStart(2, '0'); return `${MON[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()} · ${p(d.getUTCHours())}:${p(d.getUTCMinutes())} UTC`; };

async function api(path, body) {
  const r = await fetch(API + path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
  let j = null;
  try { j = await r.json(); } catch { /* not json */ }
  if (!r.ok || !j?.ok) throw new Error(j?.error || 'PnL cards open together with the first pools. If pools are already open, try again in a minute.');
  return j;
}

/* ------------------------------------------------------------------ 1. wallet */
const note = (t) => { $('#pn-note').textContent = t; };
async function load(addr) {
  owner = addr; pair = null; list = []; draw(); syncMake();
  $('#pn-list').innerHTML = `<p class="pnl-empty pnl-wait"><i aria-hidden="true"></i>Reading ${esc(short(addr))} from the chain. This takes a few seconds.</p>`;
  note(`Wallet ${short(addr)}`);
  try {
    if ((await deployments()).launched !== true) throw new Error('PnL cards open together with the first pools. Palantius has no pools on Robinhood Chain yet.');
    const j = await api(`/positions?owner=${addr}`);
    if (owner !== addr) return;
    list = j.positions || [];
    pair = list[0]?.pair || null;
    draw();
  } catch (e) {
    if (owner === addr) $('#pn-list').innerHTML = `<p class="pnl-empty">${esc(e.message)}</p>`;
  }
  syncMake();
}
$('#pn-connect').onclick = async () => {
  const a = wallet.state().account || await connectWallet();
  if (a) { $('#pn-addr').value = a; load(a); }
};
$('#pn-form').onsubmit = (e) => {
  e.preventDefault();
  const a = $('#pn-addr').value.trim();
  if (!ADDR.test(a)) { toast('Paste a wallet address: 0x and 40 characters.'); return; }
  load(a);
};
wallet.onChange(() => {
  const a = wallet.state().account;
  $('#pn-connect').textContent = a ? `Use ${short(a)}` : 'Connect wallet';
});

/* ------------------------------------------------------------------ 2. positions */
function draw() {
  const el = $('#pn-list');
  if (!owner) return;
  if (!list.length) { el.innerHTML = '<p class="pnl-empty">No Palantius deposits from this wallet yet. Add liquidity in any pool and come back.</p>'; return; }
  el.innerHTML = list.map((p) => {
    const st = !p.open ? 'Closed' : p.inRange ? 'In range' : 'Out of range';
    return `<button class="pnl-pos${p.pair === pair ? ' on' : ''}" type="button" data-pair="${esc(p.pair)}" aria-pressed="${p.pair === pair}">
      ${pairImg(tok(p.x), tok(p.y), 30)}
      <span class="pp-n"><b>${esc(name(p))}</b><small>Bin step ${esc(p.binStep)} · <i class="${!p.open ? '' : p.inRange ? 'in' : 'out'}">${st}</i></small></span>
      <span class="pp-v mono ${p.pnl >= 0 ? 'up' : 'down'}">${pct(p.pnlPct)}</span>
    </button>`;
  }).join('');
}
$('#pn-list').onclick = (e) => {
  const b = e.target.closest('[data-pair]');
  if (!b) return;
  pair = b.dataset.pair; draw(); syncMake();
};

/* ------------------------------------------------------------------ 3. art */
$('#pn-arts').innerHTML = ARTS.map(([k, label], i) => `<button class="pnl-art${i ? '' : ' on'}" type="button" role="radio" aria-checked="${!i}" data-art="${k}" aria-label="${label}"><img src="/img/art/${k}.webp" alt="" width="160" height="90" loading="lazy" decoding="async"></button>`).join('');
$('#pn-arts').onclick = (e) => {
  const b = e.target.closest('[data-art]');
  if (!b) return;
  art = b.dataset.art;
  for (const x of document.querySelectorAll('.pnl-art')) { const on = x === b; x.classList.toggle('on', on); x.setAttribute('aria-checked', on); }
  if (!card) $('#pn-img').src = `/img/art/${art}.webp`;
  syncMake();
};

/* ------------------------------------------------------------------ make and share */
function syncMake() {
  const b = $('#pn-make');
  b.disabled = busy || !owner || !pair;
  b.textContent = busy ? 'Reading the chain...' : card && card.pair === pair && card.art === art && card.owner.toLowerCase() === owner?.toLowerCase() ? 'Make it again' : 'Make my card';
}
$('#pn-make').onclick = async () => {
  if (busy || !owner || !pair) return;
  busy = true; syncMake();
  $('#pn-card').classList.add('wait');
  try {
    const j = await api('/card', { owner, pair, art });
    show(j.card, true);
    history.replaceState(null, '', `/pnl?c=${j.card.id}`);
  } catch (e) { toast(e.message, 5000); }
  busy = false; syncMake();
  $('#pn-card').classList.remove('wait');
};
function show(c, fresh) {
  card = c;
  const img = $('#pn-img');
  img.src = `/e/pnl-${c.id}.png`;
  img.alt = `PnL card: ${pct(c.pnlPct)} on ${name(c)}, bin step ${c.binStep}`;
  $('#pn-cap').hidden = true;
  $('#pn-card').classList.add('made');
  const text = `My ${name(c)} DLMM position on Palantius: ${pct(c.pnlPct)}, read from Robinhood Chain.`;
  $('#pn-x').href = `https://x.com/intent/post?text=${encodeURIComponent(text)}&url=${encodeURIComponent(shareUrl(c.id))}`;
  $('#pn-dl').href = `/e/pnl-${c.id}.png`;
  $('#pn-dl').setAttribute('download', `palantius-pnl-${c.id}.png`);
  $('#pn-forum').href = `/forum#/new?card=${c.id}`;
  $('#pn-share').hidden = false;
  $('#pn-meta').textContent = `${short(c.owner)} · block ${Number(c.block).toLocaleString('en-US')} · ${stamp(c.blockAt)}`;
  if (fresh) toast('Card made. Share it anywhere.');
}
$('#pn-copy').onclick = async () => {
  if (!card) return;
  try { await navigator.clipboard.writeText(shareUrl(card.id)); toast('Link copied'); } catch { toast(shareUrl(card.id), 6000); }
};

/* ------------------------------------------------------------------ a shared card: /pnl?c=<id> */
const seen = new URLSearchParams(location.search).get('c');
if (seen && /^[a-z0-9]{10}$/.test(seen)) {
  api(`/card/${seen}`).then((j) => {
    const c = j.card;
    show(c, false);
    const box = $('#pn-seen');
    box.innerHTML = `<p><b>${esc(pct(c.pnlPct))} on ${esc(name(c))}</b>, a card made from wallet ${esc(short(c.owner))} at block ${Number(c.block).toLocaleString('en-US')}. Make one for your own position below.</p>`;
    box.hidden = false;
  }).catch(() => {});
}
// the forum ships the same day: show its button once /forum answers
fetch('/forum', { method: 'HEAD' }).then((r) => { if (r.ok) $('#pn-forum').hidden = false; }).catch(() => {});
