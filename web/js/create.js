// Create a pool (/create): a token, a quote asset, a bin step and a starting price -> LBFactory.createLBPair.
// Before launch it works as a calculator and the button says when it switches on.
// The opening bin's price is checked against the pair's price on Robinhood Chain (js/refprice.js): a gap over 2% warns, over
// 10% needs a tick before Create pool works, and the check runs again on fresh prices right before the transaction.
import { toast, connectWallet } from './shell.js';
import { $, $$, esc } from './util.js';
import { TOKENS, BY_SYM } from './tokens.js';
import { live, dep, read, token, sym, nameOf, logoOf, fmtPrice, PRESETS, QUOTES, send, why, me } from './chain.js';
import { idFromPrice, priceFromId } from './dlmm/index.js';
import { refPrice, plain } from './refprice.js';

let X = null, Y = BY_SYM.USDG, step = 10, isLive = false;
let ref = null, refKey = '', refBusy = false, ack = false;
const WARN = 0.02, STOP = 0.10;
const tk = (t, s = 24) => `<span class="tk-l" style="--s:${s}px"><img src="${esc(logoOf(t) || '/brand/sun-96.webp')}" alt="" width="${s}" height="${s}"></span>${esc(sym(t))}`;
const st = (msg, cls = '') => { const el = $('#cr-st'); el.className = 'status ' + cls; el.innerHTML = msg; };

// ---------------------------------------------------------------- the token picker
const pick = $('#pick-x'), list = $('.pick-list', pick), items = $('.pl-items', pick), search = $('input', list);
const ORDER = { stock: 0, major: 1, stable: 2, token: 3, meme: 4 };
const all = [...TOKENS].sort((a, b) => ORDER[a.k] - ORDER[b.k]);
function fill(q = '') {
  const s = q.trim().toLowerCase();
  const found = all.filter((t) => !s || [t.s, t.n, t.u, t.a].some((v) => v && v.toLowerCase().includes(s))).slice(0, 60);
  items.innerHTML = found.map((t) => `<button type="button" role="option" data-a="${t.a}">${tk(t, 26)}<span class="dim" style="font-size:13px">${esc(nameOf(t))}</span><small>${esc(t.i || t.k)}</small></button>`).join('') ||
    (/^0x[0-9a-fA-F]{40}$/.test(q.trim()) ? `<button type="button" role="option" data-a="${q.trim()}"><span class="tk-l" style="--s:26px"><img src="/brand/sun-96.webp" alt=""></span>Use ${esc(q.trim().slice(0, 10))}...</button>` : '<p class="fine" style="padding:8px">No token found. Paste its address.</p>');
}
const open = (v) => { list.hidden = !v; $('.pick-btn', pick).setAttribute('aria-expanded', String(v)); if (v) { fill(search.value); search.focus(); } };
$('.pick-btn', pick).addEventListener('click', () => open(list.hidden));
search.addEventListener('input', () => fill(search.value));
document.addEventListener('click', (e) => { if (!pick.contains(e.target)) open(false); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') open(false); });
items.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-a]');
  if (!b) return;
  open(false);
  try { setX(await token(b.dataset.a)); } catch (err) { st(`That address is not a token on Robinhood Chain (${esc(why(err))})`, 'err'); }
});
function setX(t) {
  X = t;
  $('#x-cur').innerHTML = tk(t, 26);
  if (X.a.toLowerCase() === Y.a.toLowerCase()) setY(BY_SYM[QUOTES.find((q) => BY_SYM[q].a.toLowerCase() !== X.a.toLowerCase())]);
  update();
}

// ---------------------------------------------------------------- quote asset and bin step
const qseg = $('#quote-seg');
qseg.innerHTML = QUOTES.map((q) => `<button type="button" data-q="${q}" aria-pressed="${q === 'USDG'}">${tk(BY_SYM[q], 18)}</button>`).join('');
function setY(t) { Y = t; $$('[data-q]', qseg).forEach((b) => b.setAttribute('aria-pressed', String(BY_SYM[b.dataset.q] === t))); update(); }
$$('[data-q]', qseg).forEach((b) => b.addEventListener('click', () => { if (X && BY_SYM[b.dataset.q].a.toLowerCase() === X.a.toLowerCase()) return; setY(BY_SYM[b.dataset.q]); }));
$('#steps').innerHTML = PRESETS.map((p) => `<button type="button" data-st="${p.binStep}" aria-pressed="${p.binStep === step}"><b>${p.binStep}</b><small>fee ${p.baseFee < 0.1 ? p.baseFee.toFixed(2) : p.baseFee.toFixed(2).replace(/0$/, '')}%</small></button>`).join('');
$$('[data-st]').forEach((b) => b.addEventListener('click', () => { step = Number(b.dataset.st); $$('[data-st]').forEach((x) => x.setAttribute('aria-pressed', String(x === b))); update(); }));
$('#px').addEventListener('input', update);

// ---------------------------------------------------------------- the summary
let opening = null;
function update() {
  opening = null;
  $('#px-l').textContent = X ? `${sym(Y)} for 1 ${sym(X)}` : '';
  $('#px-t').innerHTML = tk(Y);
  $('#sm-pair').textContent = X ? `${sym(X)} / ${sym(Y)}` : '-';
  $('#sm-step').textContent = `${step} (${(step / 100).toFixed(2)}% per bin)`;
  $('#sm-fee').textContent = `${PRESETS.find((p) => p.binStep === step).baseFee}% plus a variable part`;
  const v = $('#px').value.trim();
  $('#px-note').textContent = 'The pool opens at the bin nearest this price.';
  if (X && v && Number(v) > 0) {
    try {
      const id = idFromPrice(v, step, X.d, Y.d);
      opening = id;
      $('#sm-id').textContent = id;
      $('#sm-px').textContent = `${fmtPrice(priceFromId(id, step, X.d, Y.d))} ${sym(Y)}`;
      $('#sm-next').textContent = `${fmtPrice(priceFromId(id - 1, step, X.d, Y.d))} / ${fmtPrice(priceFromId(id + 1, step, X.d, Y.d))}`;
    } catch { $('#px-note').textContent = 'That price is outside the range a pool can hold'; }
  }
  if (!opening) { $('#sm-id').textContent = '-'; $('#sm-px').textContent = '-'; $('#sm-next').textContent = '-'; }
  ack = false;
  $('#ref-ok').checked = false;
  const key = X ? `${X.a}:${Y.a}`.toLowerCase() : '';
  if (key !== refKey) loadRef(key);
  renderRef();
}

// ---------------------------------------------------------------- the market price check
async function loadRef(key, fresh = false) {
  const old = key === refKey ? ref : null; // a failed fresh read keeps the last good price
  refKey = key;
  ref = null;
  if (!key) return renderRef();
  refBusy = true;
  renderRef();
  const r = await refPrice(X, Y, { fresh }).catch(() => null);
  if (key !== refKey) return; // the pair changed meanwhile
  ref = r || old;
  refBusy = false;
  renderRef();
}
/** The gap between the opening bin's price and the reference: { g (signed fraction), text }, or null. */
function gap() {
  if (!ref || opening == null || !X) return null;
  const g = priceFromId(opening, step, X.d, Y.d) / ref.price - 1;
  if (!Number.isFinite(g)) return null;
  const a = Math.abs(g) * 100;
  const n = a < 0.05 ? '0%' : `${a < 10 ? a.toFixed(1) : Math.round(a).toLocaleString('en-US')}%`;
  return { g, text: a < 0.05 ? 'level with' : `${n} ${g > 0 ? 'above' : 'below'}`, n };
}
const needsAck = () => { const d = gap(); return !!d && Math.abs(d.g) >= STOP && !ack; };
function syncBtn() {
  const btn = $('#create-btn');
  btn.disabled = !isLive || needsAck();
  btn.textContent = isLive ? 'Create pool' : 'Opens when the contracts are live';
}
function renderRef() {
  const box = $('#ref'), txt = $('#ref-txt'), use = $('#ref-use'), warn = $('#ref-warn'), tick = $('#ref-ack');
  box.hidden = !X;
  use.hidden = true; warn.hidden = true; tick.hidden = true;
  box.className = 'ref';
  if (X && refBusy) txt.textContent = 'Checking the price on Robinhood Chain...';
  else if (X && !ref) {
    box.className = 'ref none';
    txt.textContent = `No price found for ${sym(X)} in ${sym(Y)} on Robinhood Chain. Check one elsewhere before you create: this pool cannot be created again at this bin step, and only trading moves its price.`;
  } else if (X) {
    const p = `<b>${esc(fmtPrice(ref.price))} ${esc(sym(Y))}</b>`;
    txt.innerHTML = ref.source === 'palantius'
      ? `Palantius's ${esc(sym(X))} / ${esc(sym(Y))} pool at bin step ${ref.binStep} trades at ${p}`
      : `Market price on Robinhood Chain: ${p}, from its Uniswap pools${ref.thin ? '. They are thin, so take it as rough' : ''}`;
    use.hidden = false;
    const d = gap();
    if (d) {
      const a = Math.abs(d.g);
      warn.hidden = false;
      warn.className = 'ref-warn ' + (a < WARN ? 'ok' : a < STOP ? 'mid' : 'bad');
      if (a >= WARN) box.className = 'ref ' + (a < STOP ? 'mid' : 'bad');
      warn.textContent = a < WARN
        ? `Your opening price is ${d.text} it.`
        : a < STOP
          ? `Your opening price is ${d.text} it. Traders can trade against the first liquidity at that gap, at the cost of whoever adds it.`
          : `Your opening price is ${d.text} it. Traders will take the first liquidity at that gap, and this pool cannot be created again at bin step ${step}: only trading moves its price afterwards.`;
      if (a >= STOP) {
        tick.hidden = false;
        $('#ref-ack-t').textContent = `I understand this pool opens ${d.text} that price`;
      }
    }
  }
  syncBtn();
}
$('#ref-use').addEventListener('click', () => { if (!ref) return; $('#px').value = plain(ref.price); update(); });
$('#ref-ok').addEventListener('change', (e) => { ack = e.target.checked; syncBtn(); });

$('#create-btn').addEventListener('click', async () => {
  const btn = $('#create-btn');
  try {
    if (!isLive) return;
    if (!X) return st('Choose a token first', 'err');
    if (opening == null) return st('Type a starting price', 'err');
    if (!me() && !(await connectWallet())) return;
    const D = await dep();
    const info = await read(D.factory, 'LBFactory', 'getLBPairInformation', [X.a, Y.a, step]);
    if (info && !/^0x0{40}$/.test(info.LBPair)) { st(`This pool already exists. <a href="/pool/${info.LBPair}">Open it</a>`, 'err'); return; }
    st('Checking the price on Robinhood Chain again...');
    const was = gap();
    await loadRef(refKey, true);
    if (needsAck()) { st('The market price moved: read the warning under the starting price first', 'err'); return; }
    const now = gap();
    if (was && now && Math.abs(now.g) >= WARN && Math.abs(was.g) < WARN) { st(`The market price moved: your opening price is now ${now.text} it. Press Create pool again to go ahead.`, 'err'); return; }
    st('');
    btn.disabled = true;
    st('Confirm in your wallet');
    const r = await send(D.factory, 'LBFactory', 'createLBPair', [X.a, Y.a, opening, step], 0n, (s) => { if (s === 'mining') st('Creating the pool...'); });
    if (!r.ok) throw new Error('the transaction reverted');
    const made = await read(D.factory, 'LBFactory', 'getLBPairInformation', [X.a, Y.a, step]);
    toast('Pool created');
    st(`Created. <a href="/pool/${made.LBPair}">Open the pool and add the first liquidity</a>`, 'ok');
    setTimeout(() => { location.href = `/pool/${made.LBPair}`; }, 1600);
  } catch (e) { st(esc(why(e)), 'err'); } finally { syncBtn(); }
});

(async function init() {
  isLive = await live();
  $('#pre-note').hidden = isLive;
  const qx = new URLSearchParams(location.search).get('x');
  if (qx) { try { setX(BY_SYM[qx] || (await token(qx))); } catch { /* ignore a bad link */ } }
  update();
})();
