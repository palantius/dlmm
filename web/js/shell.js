// Shell for every page: toasts, the wallet button and picker, the header's X, GitHub and Telegram buttons.
// Every page imports this first.
import * as wallet from './wallet.js';
import { $, $$, esc, short } from './util.js';
import { SITE } from './config.js';

// ---------------------------------------------------------------- toast
let tt;
export function toast(msg, ms = 3200) {
  let el = $('#toast');
  if (!el) { el = document.createElement('div'); el.id = 'toast'; el.className = 'toast'; el.setAttribute('role', 'status'); document.body.appendChild(el); }
  el.textContent = msg; el.hidden = false;
  clearTimeout(tt); tt = setTimeout(() => { el.hidden = true; }, ms);
}

// ---------------------------------------------------------------- wallet button + picker
const btn = $('#wallet-btn');
const WALLET_ICON = '<svg class="wi" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M4.5 8V7a2.5 2.5 0 0 1 2.5-2.5h10.5V8" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><rect x="3.5" y="8" width="17" height="11.5" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.8"/><circle cx="16.3" cy="13.75" r="1.35" fill="currentColor"/></svg>';
function paint(s) {
  if (!btn) return;
  if (s.account) { btn.innerHTML = `${WALLET_ICON}<i class="dot"></i><span class="addr">${short(s.account)}</span>`; btn.title = 'Disconnect'; btn.setAttribute('aria-label', `Wallet ${short(s.account)}, press to disconnect`); }
  else { btn.innerHTML = `${WALLET_ICON}<span class="wl">Connect wallet</span>`; btn.title = ''; btn.setAttribute('aria-label', 'Connect wallet'); }
}
wallet.onChange(paint);
paint(wallet.state());
wallet.restore();

function picker() {
  return new Promise((resolve) => {
    let m = $('#wallet-modal');
    if (!m) {
      m = document.createElement('div');
      m.id = 'wallet-modal'; m.className = 'modal'; m.hidden = true;
      m.innerHTML = '<div class="modal-card" role="dialog" aria-modal="true" aria-labelledby="wm-t"><h3 id="wm-t">Connect a wallet</h3><div id="wm-list" style="display:grid;gap:8px"></div><p class="fine">Palantius runs on Robinhood Chain. Your wallet will be asked to switch to it.</p><button class="btn btn-ghost btn-sm" id="wm-x" type="button">Cancel</button></div>';
      document.body.appendChild(m);
    }
    const ws = wallet.state().wallets;
    $('#wm-list', m).innerHTML = ws.length
      ? ws.map((w) => `<button class="wopt" type="button" data-u="${esc(w.uuid)}">${w.icon ? `<img src="${esc(w.icon)}" alt="">` : ''}<b>${esc(w.name)}</b></button>`).join('')
      : '<p class="fine">No browser wallet found. Install MetaMask, Rabby or another EVM wallet, then reload this page.</p>';
    m.hidden = false;
    const done = (v) => { m.hidden = true; m.onclick = null; resolve(v); };
    m.onclick = (e) => {
      const o = e.target.closest('[data-u]');
      if (o) return done(o.dataset.u);
      if (e.target === m || e.target.id === 'wm-x') done(null);
    };
  });
}

export async function connectWallet() {
  const s = wallet.state();
  if (s.account) return s.account;
  await new Promise((r) => setTimeout(r, 60));
  const list = wallet.state().wallets;
  let uuid = null;
  if (list.length !== 1) { uuid = await picker(); if (!uuid) return null; }
  try { return await wallet.connect(uuid); }
  catch (e) { toast(e?.code === 4001 ? 'Connection cancelled' : String(e.message || e)); return null; }
}

btn?.addEventListener('click', async () => {
  if (wallet.state().account) { wallet.disconnect(); toast('Wallet disconnected'); return; }
  await connectWallet();
});

// ---------------------------------------------------------------- X and GitHub: shown once their links are set (js/config.js)
for (const [sel, url, label] of [['[data-gh]', SITE.github, 'GitHub'], ['[data-x]', SITE.x, 'X']]) $$(sel).forEach((a) => {
  if (!/^https:\/\//.test(url || '')) { a.remove(); return; }
  a.href = url; a.target = '_blank'; a.rel = 'noopener'; a.title = `Palantius on ${label}`;
});

// ---------------------------------------------------------------- "Trade with TG bot" (both headers): the bot at SITE.telegram;
// with no link set the button is not shown
$$('[data-tg]').forEach((a) => {
  if (!/^https:\/\/t\.me\//.test(SITE.telegram || '')) { a.style.display = 'none'; return; }
  a.href = SITE.telegram; a.target = '_blank'; a.rel = 'noopener';
});

// the header's More menu: a click opens it (touch, keyboard); with a mouse, hovering opens it too (css/app.css).
// Escape, a click outside or focus leaving it closes it.
for (const m of document.querySelectorAll('[data-more]')) {
  const b = m.querySelector('.anav-mb');
  const set = (on) => { m.classList.toggle('open', on); b.setAttribute('aria-expanded', String(on)); };
  b.addEventListener('click', (e) => { e.stopPropagation(); set(!m.classList.contains('open')); });
  document.addEventListener('click', (e) => { if (!m.contains(e.target)) set(false); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && m.classList.contains('open')) { set(false); b.focus(); } });
  m.addEventListener('focusout', (e) => { if (!m.contains(e.relatedTarget)) set(false); });
}

export { wallet };
