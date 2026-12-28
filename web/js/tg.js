// The landing's Telegram section: the Palantius bot's screens in two phone frames (css/tg.css), drawn from the bot's
// own strings in js/tg-screens.js. Frame one is /start: the opening clip loads and plays only while the frame is on
// screen, then the chat scrolls down to the menu. Frame two plays a deposit in beats: /pool ETH/USDG, the pool card
// with its bins, a typed /add, the review, Confirm, the result, then a range alert. Phones show one frame at a time and
// move from one to the other (the dots switch by hand). Nothing runs off screen. Reduced motion: the clip's poster
// and still frames.
import { SITE } from './config.js';
import { BOT, START, POOL } from './tg-screens.js';

const sec = document.getElementById('telegram');
const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
const single = matchMedia('(max-width: 680px)');

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// the handle under the button, from SITE.telegram
const handle = String(SITE.telegram || '').match(/t\.me\/([A-Za-z0-9_]{4,32})/)?.[1];
document.querySelectorAll('[data-tg-handle]').forEach((e) => { if (handle) e.textContent = '@' + handle; else e.hidden = true; });

/* ---------------------------------------------------------------- drawing */
const SVG = (d, vb = '0 0 24 24') => `<svg viewBox="${vb}" aria-hidden="true">${d}</svg>`;
const I = {
  back: SVG('<path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>'),
  more: SVG('<circle cx="12" cy="5.5" r="1.7" fill="currentColor"/><circle cx="12" cy="12" r="1.7" fill="currentColor"/><circle cx="12" cy="18.5" r="1.7" fill="currentColor"/>'),
  menu: SVG('<path d="M5 7h14M5 12h14M5 17h9" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>'),
  clip: SVG('<path d="M16.5 7.5l-7.3 7.3a1.8 1.8 0 0 0 2.5 2.5l7.6-7.6a3.6 3.6 0 0 0-5.1-5.1L6.4 12.4a5.4 5.4 0 0 0 7.6 7.6l6-6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>'),
  mic: SVG('<rect x="9" y="3.5" width="6" height="11" rx="3" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v2.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>'),
  arrow: SVG('<path d="M3.2 1.6h5.2v5.2M8.2 1.8 1.8 8.2" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>', '0 0 10 10'),
};

// The bot's Telegram HTML (<b>, <code>, <a>). Telegram also colours /commands like links.
const rich = (s) => s
  .replace(/(^|[\s(])(\/[a-z]{3,})\b/g, '$1<span class="tg-a">$2</span>')
  .replace(/<a>/g, '<span class="tg-a">').replace(/<\/a>/g, '</span>');

const kb = (rows) => `<div class="tg-kb">${rows.map((r) => `<div class="tg-row">${r.map((k) => {
  const t = typeof k === 'string' ? k : k.t, url = typeof k === 'object' && k.url;
  return `<span class="tg-k${url ? ' url' : ''}" data-k="${esc(t)}"><span class="tg-kt">${esc(t)}</span>${url ? I.arrow : ''}</span>`;
}).join('')}</div>`).join('')}</div>`;

function inner(m) {
  const media = m.media === 'video'
    ? '<video class="tg-media" muted loop playsinline preload="none" disablepictureinpicture disableremoteplayback tabindex="-1" width="960" height="542" poster="/img/tg/start-poster.webp"><source src="/img/tg/start.mp4" type="video/mp4"></video>'
    : '';
  return `<div class="tg-b${media ? ' has-media' : ''}">${media}<p class="tg-t">${rich(m.text)}</p></div>${m.keys ? kb(m.keys) : ''}`;
}
const msg = (m, id = '', cls = '') => `<div class="tg-m ${m.from === 'me' ? 'me' : 'bot'}${m.keys ? ' has-kb' : ''}${cls}"${id ? ` data-id="${id}"` : ''}>${inner(m)}</div>`;

function phone(fig, col) {
  fig.innerHTML = `<div class="tg-scr" aria-hidden="true">
  <div class="tg-head"><span class="tg-ic">${I.back}</span><span class="tg-av"><img src="/brand/sun-96.webp" alt="" width="22" height="22"></span><span class="tg-name"><b>${esc(BOT.name)}</b><small>${esc(BOT.status)}</small></span><span class="tg-ic">${I.more}</span></div>
  <div class="tg-chat"><div class="tg-col">${col}</div></div>
  <div class="tg-bar"><span class="tg-menu">${I.menu}Menu</span><span class="tg-in">Message</span><span class="tg-ic">${I.clip}</span><span class="tg-ic">${I.mic}</span></div>
</div>`;
}

/* ---------------------------------------------------------------- one frame: its chat column, scrolled by transform */
function frame(fig) {
  const chat = fig.querySelector('.tg-chat'), col = fig.querySelector('.tg-col');
  let last = () => 0;
  const place = (fn, anim = true) => {
    last = fn;
    const h = chat.clientHeight, c = col.offsetHeight;
    const y = Math.min(Math.max(fn(h), h - c), Math.max(0, h - c));
    col.style.transition = anim && !reduce ? '' : 'none';
    col.style.transform = `translate3d(0, ${Math.round(y)}px, 0)`;
    if (!anim) void col.offsetHeight;
  };
  return {
    fig, col,
    $: (s) => col.querySelector(s),
    top: (el, anim) => place(() => 8 - el.offsetTop, anim),
    bottom: (el, anim) => place((h) => h - 8 - (el.offsetTop + el.offsetHeight), anim),
    end: (anim) => place((h) => h - col.offsetHeight, anim),
    again: () => place(last, false),
    fade: (on) => col.classList.toggle('is-out', !on),
  };
}
function reveal(el) {
  el.classList.remove('off');
  if (reduce) return;
  el.classList.add('enter');
  void el.offsetHeight;
  el.classList.remove('enter');
}
function press(scope, label) {
  const k = [...scope.querySelectorAll('.tg-k')].find((e) => e.dataset.k === label);
  if (!k || reduce) return;
  k.classList.add('is-press');
  setTimeout(() => k.classList.remove('is-press'), 420);
}

/* ---------------------------------------------------------------- beats: run while the frame is live, wait where they are otherwise */
function beats(steps, isLive) {
  let i = 0, timer = 0, waiting = false;
  const tick = () => {
    timer = 0;
    if (!isLive()) { waiting = true; return; }
    const [fn, ms] = steps[i];
    i = (i + 1) % steps.length;
    if (fn() === 'stop') return;
    timer = setTimeout(tick, ms);
  };
  return {
    wake() { if (waiting && !timer) { waiting = false; tick(); } },
    restart() { clearTimeout(timer); timer = 0; waiting = false; i = 0; tick(); },
    stop() { clearTimeout(timer); timer = 0; waiting = false; },
  };
}

/* ---------------------------------------------------------------- the section */
let built = false;
function build() {
  if (built) return;
  built = true;
  const figs = { start: sec.querySelector('[data-screen=start]'), pool: sec.querySelector('[data-screen=pool]') };
  const wrap = sec.querySelector('.tg-phones');
  const dots = [...sec.querySelectorAll('.tg-dot')];
  phone(figs.start, START.map((m) => msg(m)).join(''));
  phone(figs.pool, msg(POOL.ask, 'ask') + msg(POOL.card, 'card') + msg(POOL.add, 'add', ' off') + msg(POOL.review, 'review', ' off')
    + msg(POOL.working, 'run', ' off') + msg(POOL.alert, 'alert', ' off'));
  const A = frame(figs.start), B = frame(figs.pool);
  const video = A.$('video');
  const seen = { start: false, pool: false };
  let shown = 'start', manual = false;
  const isOn = (n) => !single.matches || shown === n;
  const live = (n) => seen[n] && isOn(n) && !document.hidden;

  // the clip plays only while its frame is live
  const syncVideo = () => {
    if (!video || reduce) return;
    if (live('start')) { if (video.paused) video.play().catch(() => {}); }
    else if (!video.paused) video.pause();
  };

  const el = { start: A.$('.tg-m'), card: B.$('[data-id=card]'), add: B.$('[data-id=add]'), review: B.$('[data-id=review]'), run: B.$('[data-id=run]'), alert: B.$('[data-id=alert]') };
  const resetB = () => {
    for (const k of ['add', 'review', 'run', 'alert']) el[k].classList.add('off');
    el.review.classList.remove('kb-off', 'kb-gone');
    el.run.classList.remove('has-kb'); el.run.innerHTML = inner(POOL.working);
  };
  const toNext = (n) => (single.matches && !manual ? (show(n), 'stop') : null);

  const seqA = beats([
    [() => { A.top(el.start, false); A.fade(true); }, 4600],
    [() => A.end(), 5600],
    [() => toNext('pool') || A.fade(false), 460],
  ], () => live('start'));
  const seqB = beats([
    [() => { resetB(); B.top(B.$('[data-id=ask]'), false); B.fade(true); }, 2400],
    [() => B.bottom(el.card), 3400],
    [() => { reveal(el.add); B.bottom(el.add); }, 1500],
    [() => { reveal(el.review); B.bottom(el.review); }, 3600],
    [() => press(el.review, POOL.confirm), 440],
    [() => el.review.classList.add('kb-off'), 240],
    [() => { el.review.classList.add('kb-gone'); reveal(el.run); B.bottom(el.run); }, 1500],
    [() => { el.run.innerHTML = inner(POOL.done); el.run.classList.add('has-kb'); B.bottom(el.run); }, 2800],
    [() => { reveal(el.alert); B.bottom(el.alert); }, 4200],
    [() => toNext('start') || B.fade(false), 480],
  ], () => live('pool'));

  function still() { // reduced motion: the clip's poster, the card with the review under it
    A.top(el.start, false);
    reveal(el.add); reveal(el.review);
    B.bottom(el.review, false);
  }
  function show(n) {
    shown = n;
    wrap.dataset.show = n;
    for (const f of Object.values(figs)) f.classList.toggle('is-on', f.dataset.screen === n);
    dots.forEach((d) => d.setAttribute('aria-pressed', String(d.dataset.to === n)));
    syncVideo();
    if (reduce) return;
    if (!single.matches) { seqA.wake(); seqB.wake(); return; }
    (n === 'start' ? seqB : seqA).stop();
    (n === 'start' ? seqA : seqB).restart();
  }
  dots.forEach((d) => d.addEventListener('click', () => { manual = true; show(d.dataset.to); }));
  single.addEventListener('change', () => { manual = false; show('start'); if (!single.matches && !reduce) { seqA.restart(); seqB.restart(); } });

  const vis = new IntersectionObserver((es) => {
    for (const e of es) seen[e.target.dataset.screen] = e.isIntersecting;
    syncVideo();
    if (!reduce) { seqA.wake(); seqB.wake(); }
  }, { threshold: 0.2 });
  // loops in the section's CSS (the button's sheen) pause off screen too: css/motion.css reads data-zone + data-live
  const zone = new IntersectionObserver(([e]) => sec.toggleAttribute('data-live', e.isIntersecting), { rootMargin: '80px 0px' });
  sec.setAttribute('data-zone', '');
  zone.observe(sec);
  document.addEventListener('visibilitychange', () => { syncVideo(); if (!document.hidden && !reduce) { seqA.wake(); seqB.wake(); } });
  let rt = 0;
  addEventListener('resize', () => { clearTimeout(rt); rt = setTimeout(() => { A.again(); B.again(); }, 150); }, { passive: true });

  (document.fonts?.ready || Promise.resolve()).then(() => sleep(0)).then(() => {
    show('start');
    if (reduce) still();
    else { seqA.restart(); seqB.restart(); }
    Object.values(figs).forEach((f) => vis.observe(f));
  });
}

if (sec) {
  // build the frames a little before they come into view
  const near = new IntersectionObserver(([e], o) => { if (e.isIntersecting) { o.disconnect(); build(); } }, { rootMargin: '900px 0px' });
  near.observe(sec);
}
