// The hero: scrolling tilts the view down to the whole gate, walks up the paved way between the two columns and
// through the open doors, and comes out over the valley behind it (css/hero.css lays the pieces out).
const $ = (s) => document.querySelector(s);
const hero = $('#hero'), img = $('.hv-img'), copy = $('.hero-copy'), beyond = $('.hv-beyond'), step = $('.hero-step');
const page = $('.pillars'), view = $('.hv'), L = $('.hero-pil .pil-l'), R = $('.hero-pil .pil-r');
const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;

if (hero && img) {
  let W, H, iw, ih, y0, y1, tall, top, run, cur = -1, want = 0, raf = 0, far = false;
  const clamp = (v) => Math.min(1, Math.max(0, v)), ease = (t) => t * t * (3 - 2 * t), part = (p, a, b) => ease(clamp((p - a) / (b - a)));
  const size = () => {
    W = hero.clientWidth; H = $('.hero-pin').clientHeight; tall = W / H < .82;
    const ar = tall ? 1240 / 2000 : 2880 / 2126;
    iw = Math.max(W * (tall ? 1.16 : 1.02), H * ar * (tall ? .98 : .9)); ih = iw / ar;
    img.style.setProperty('--iw', iw + 'px'); img.style.setProperty('--ih', ih + 'px');
    // the roof's peak starts just under the buttons; then the view settles with the foot of the stair near the bottom
    const roof = tall ? .43 : .152, foot = tall ? .885 : .845;
    const under = copy.offsetTop + copy.offsetHeight + (tall ? 18 : 12);
    y0 = Math.max(under - roof * ih, Math.min(0, H - ih)); y1 = Math.min(y0, H * .97 - foot * ih);
    img.style.transformOrigin = `50% ${tall ? 74 : 62.4}%`;
    run = Math.max(1, hero.offsetHeight - H); top = hero.offsetTop; cur = -1; tick();
  };
  function draw(p) {
    const tilt = part(p, 0, .34), walk = clamp((p - .2) / .66), s = Math.pow(tall ? 9 : 8, walk * walk);
    img.style.transform = `translate3d(0,${(y0 + (y1 - y0) * tilt + (H * .5 - (y1 + ih * (tall ? .74 : .624))) * part(p, .3, .72)).toFixed(1)}px,0) scale(${s.toFixed(4)})`;
    if (far !== p > .26) { far = !far; view.classList.toggle('hv-far', far); view.dispatchEvent(new Event('pal:far')); } // the light rests while walking in
    const c = part(p, .02, .24);
    copy.style.opacity = 1 - c; copy.style.transform = `translate3d(0,${(-90 * c).toFixed(1)}px,0)`; copy.style.pointerEvents = c > .5 ? 'none' : '';
    step.style.transform = `translate3d(0,${(110 * part(p, .1, .32)).toFixed(1)}%,0)`;
    const b = part(p, .6, .8);
    beyond.style.opacity = b; beyond.style.transform = `scale(${(1.22 - .22 * part(p, .58, 1)).toFixed(4)})`; img.style.visibility = b > .995 ? 'hidden' : '';
    // the valley clears into the marble of the page, where the same two columns stand again
    const back = part(p, .86, 1); view.style.opacity = 1 - back; page.style.opacity = back;
    // walking between the columns: they grow and pass out of view
    const k = part(p, .24, .6), z = 1 + .6 * k, x = 110 * k;
    L.style.transform = `translate3d(${-x}%,0,0) scale(${z})`; R.style.transform = `translate3d(${x}%,0,0) scale(${z})`;
  }
  function tick() {
    raf = 0; want = reduce ? 0 : clamp((scrollY - top) / run);
    if (cur < 0 || reduce) cur = want; else cur += (want - cur) * .16;
    if (Math.abs(want - cur) < .0006) cur = want;
    draw(cur);
    if (cur !== want) raf = requestAnimationFrame(tick);
  }
  addEventListener('scroll', () => { if (!raf) raf = requestAnimationFrame(tick); }, { passive: true });
  addEventListener('resize', size, { passive: true });
  document.fonts?.ready.then(size);
  size();
}
