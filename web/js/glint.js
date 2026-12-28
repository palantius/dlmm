// The landing's light. Every few seconds one pass of light crosses the scene: over the gate's enamel, then the title,
// then the first button; between passes a single glint wakes somewhere on the stonework. A mouse carries its own light
// over the enamel, gold dust hangs in the air, and each section's title catches the light once when it comes into view.
// Everything stops while it is off screen or the tab is hidden, and none of it runs for reduced motion.
const $ = (s, r = document) => r.querySelector(s), $$ = (s) => [...document.querySelectorAll(s)];
const calm = matchMedia('(prefers-reduced-motion: reduce)').matches, sprite = window.__palSparks?.sprite;

if (!calm && sprite && Element.prototype.animate) {
  const hero = $('#hero'), view = $('.hv'), gate = $('.hv-img'), title = $('.hero-title .grad'), cta = $('.hero-cta .btn-fire');
  const rnd = (a, b) => a + Math.random() * (b - a), tall = matchMedia('(max-aspect-ratio: 82/100)');
  const url = (ink, star) => `url(${sprite(ink, star).toDataURL()})`, stars = [url(0, true), url(1, true)], dust = url(3, false);
  const make = (cls, into, tag = 'i') => { const e = document.createElement(tag); e.className = cls; e.setAttribute('aria-hidden', 'true'); into.append(e); return e; };

  // a line of light through letters: a highlight laid over their own gradient, moved across once
  function sweep(el, ms = 1150) {
    const own = el.dataset.ink || (el.dataset.ink = getComputedStyle(el).backgroundImage);
    el.style.backgroundImage = `linear-gradient(105deg, rgba(255,255,255,0) 43%, rgba(224,255,205,.95) 50%, rgba(255,255,255,0) 57%), ${own}`; el.style.backgroundSize = '260% 100%, 100% 100%'; el.style.backgroundRepeat = 'no-repeat';
    const a = el.animate({ backgroundPosition: ['100% 0, 0 0', '0% 0, 0 0'] }, { duration: ms, easing: 'cubic-bezier(.4,.1,.4,1)' });
    a.onfinish = a.oncancel = () => { el.style.backgroundImage = el.style.backgroundSize = el.style.backgroundRepeat = ''; };
  }

  // the places that catch the light, as parts of the gate's picture (wide, tall)
  const spots = [[[.5, .165], [.5, .467]], [[.272, .31], [.156, .551]], [[.728, .31], [.844, .551]], [[.5, .273], [.5, .508]], [[.527, .309], [.538, .53]], [[.474, .325], [.463, .54]], [[.291, .352], [.19, .59]], [[.709, .352], [.81, .59]], [[.456, .494], [.433, .652]], [[.544, .494], [.564, .652]], [[.131, .575], null], [[.869, .575], null], [[.23, .628], null], [[.769, .628], null]];
  const pool = [];
  function glint(parent, x, y, size) {
    let e = pool.find((n) => !n.busy); if (!e) { if (pool.length > 9) return; e = make('glint', parent); pool.push(e); }
    if (e.parentNode !== parent) parent.append(e);
    e.busy = true; e.style.left = x; e.style.top = y; e.style.setProperty('--glint', stars[Math.random() < .7 ? 0 : 1]);
    const r = rnd(-16, 16);
    e.animate([{ opacity: 0, transform: `rotate(${r}deg) scale(.1)` }, { opacity: 1, transform: `rotate(${r + 12}deg) scale(${size})`, offset: .38 }, { opacity: 0, transform: `rotate(${r + 34}deg) scale(.1)` }], { duration: rnd(760, 1150), easing: 'ease-in-out' }).onfinish = () => { e.busy = false; };
  }
  const caps = $$('.hero-pil .pil-in');
  function wake(i) {
    if (i === undefined && caps.length && Math.random() < .22 && caps[0].offsetWidth) { const [x, y] = [['21.6%', '7.6%'], ['78.4%', '7.6%'], ['50%', '9.8%']][Math.random() * 3 | 0]; return glint(caps[Math.random() * caps.length | 0], x, y, rnd(1, 1.5)); }
    const at = spots[i ?? (Math.random() * spots.length | 0)][tall.matches ? 1 : 0]; if (at) glint(gate, at[0] * 100 + '%', at[1] * 100 + '%', rnd(1.05, 1.9));
  }

  if (hero && gate && title) {
    const shine = make('hv-shine', gate, 'div'), band = make('', shine), spot = make('', shine, 'b'), air = make('motes', view, 'div'), shaft = make('hv-shaft', view);
    // dust: behind the words, over the sky and the gate
    const fill = (box, n) => { for (let i = 0; i < n; i++) { const m = make('', box); m.style.cssText = `left:${rnd(2, 98)}%;top:${rnd(30, 104)}%;--x:${rnd(-46, 46) | 0}px;--s:${rnd(.45, 1.15).toFixed(2)};--t:${rnd(8, 15).toFixed(1)}s;--w:${rnd(-14, 0).toFixed(1)}s;--mote:${dust}`; } };
    fill(air, innerWidth < 760 ? 10 : 20);
    const last = $('.final-bg'), far = last && make('motes', last, 'div'); if (far) fill(far, innerWidth < 760 ? 10 : 22);

    let seen = true, timers = [], live = false;
    const later = (f, ms) => { const t = setTimeout(() => { timers = timers.filter((x) => x !== t); f(); }, ms); timers.push(t); };
    function pass() {
      band.animate({ transform: ['translateX(0) skewX(-20deg)', 'translateX(600%) skewX(-20deg)'] }, { duration: 1700, easing: 'cubic-bezier(.4,.1,.5,1)' });
      shaft.animate([{ opacity: 0, transform: 'translateX(0) skewX(-20deg)' }, { opacity: 1, offset: .2 }, { opacity: 1, offset: .75 }, { opacity: 0, transform: 'translateX(400%) skewX(-20deg)' }], { duration: 1900, easing: 'cubic-bezier(.4,.1,.5,1)' });
      [[10, 360], [1, 560], [6, 700], [3, 880], [0, 960], [7, 1120], [2, 1260], [11, 1460]].forEach(([i, ms]) => later(() => wake(i), ms)); // stars wake where it has just been
      later(() => sweep(title), 260);
      later(() => { cta?.classList.remove('gleam'); void cta?.offsetWidth; cta?.classList.add('gleam'); }, 900);
      later(pass, rnd(6800, 8800));
    }
    function twinkle() { wake(); later(twinkle, rnd(420, 1050)); }
    function set() {
      const on = seen && !document.hidden && !view.classList.contains('hv-far'); if (on === live) return; live = on; air.classList.toggle('on', on);
      if (on) { later(pass, 700); later(twinkle, 300); } else { timers.forEach(clearTimeout); timers = []; }
    }
    new IntersectionObserver(([e]) => { seen = e.isIntersecting; set(); }).observe(hero);
    document.addEventListener('visibilitychange', set); view.addEventListener('pal:far', set);
    if (far) new IntersectionObserver(([e]) => far.classList.toggle('on', e.isIntersecting)).observe(last);

    // the mouse's own light
    if (matchMedia('(hover: hover) and (pointer: fine)').matches) {
      let tx = 0, ty = 0, x = 0, y = 0, raf = 0;
      const step = () => { x += (tx - x) * .18; y += (ty - y) * .18; spot.style.transform = `translate3d(${x.toFixed(1)}px,${y.toFixed(1)}px,0)`; raf = Math.abs(tx - x) + Math.abs(ty - y) > .4 ? requestAnimationFrame(step) : 0; };
      hero.addEventListener('pointermove', (e) => { if (!live) return; const b = gate.getBoundingClientRect(); tx = e.clientX - b.left; ty = e.clientY - b.top; if (!spot.classList.contains('on')) { x = tx; y = ty; spot.classList.add('on'); } if (!raf) raf = requestAnimationFrame(step); }, { passive: true });
      hero.addEventListener('pointerleave', () => spot.classList.remove('on'));
    }
    const start = () => set();
    if (window.__palIntro?.()) { seen = false; addEventListener('pal:intro-open', () => setTimeout(() => { seen = true; start(); }, 1900), { once: true }); } else start();
  }

  // each section's title, once
  const once = new IntersectionObserver((es) => es.forEach((e) => { if (e.isIntersecting) { once.unobserve(e.target); setTimeout(() => sweep(e.target, 1300), 260); } }), { threshold: .9, rootMargin: '0px 0px -12% 0px' });
  $$('main .grad, main .grad-warm').forEach((e) => { if (e !== title) once.observe(e); });
}
