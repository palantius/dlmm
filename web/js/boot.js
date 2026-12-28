// boot.js: runs in <head> before the first paint, on every page. It builds the temple doors (drawn by css/intro.css):
//   - the full opening, on the first visit to the landing in a session: two colossal marble doors stand shut, the sun of
//     the mark lights up on them ray by ray, PALANTIUS rises under it in the same enamel, light breaks through the seam,
//     and the doors swing in, sun and name parting with them, while the view walks through to the gate (about 3.4 s);
//   - the quick one, on every page change inside the site: the same doors close over this page and the next page opens
//     them again; and on a jump from a menu to a part of this page.
// Any key, press or wheel skips it. Never for reduced motion, a tab opened behind, or automation.
// For checking: ?intro plays the full opening, ?intro=nav the quick one, ?intro=hold keeps the doors shut.
(function () {
  var html = document.documentElement;
  var reduce = !window.matchMedia || matchMedia('(prefers-reduced-motion: reduce)').matches;
  var able = !reduce && !!html.animate;
  var store = function (k, v) { try { if (v === undefined) return sessionStorage.getItem(k); if (v === null) sessionStorage.removeItem(k); else sessionStorage.setItem(k, v); } catch (e) { return null; } };
  var landing = location.pathname === '/' || location.pathname === '/index.html';
  var CLOSE = 420, INPUT = ['pointerdown', 'keydown', 'wheel', 'touchstart'];
  var cur = null; // the doors on the stage now

  // ---------------------------------------------------------------- sparks: one small canvas of stars and dust
  // gold, emerald, pale jade, and the deeper gold of the dust that hangs in the landing's air: they read on bone marble as well as on the green doors
  var INKS = [['255,250,226', '214,164,52'], ['236,255,244', '24,150,88'], ['255,255,250', '120,206,160'], ['255,244,196', '226,164,34']], sprites = null;
  function sprite(ink, star) {
    var c = document.createElement('canvas'), g = c.getContext('2d'), r, n; c.width = c.height = 128; g.translate(64, 64);
    var glow = function (R, stops) { r = g.createRadialGradient(0, 0, 0, 0, 0, R); stops.forEach(function (s) { r.addColorStop(s[0], 'rgba(' + s[1] + ',' + s[2] + ')'); }); g.fillStyle = r; g.fillRect(-R, -R, 2 * R, 2 * R); };
    if (!star) { glow(60, [[0, ink[1], .95], [.2, ink[1], .8], [.34, ink[1], .28], [1, ink[1], 0]]); glow(13, [[0, ink[0], 1], [.5, ink[0], .85], [1, ink[0], 0]]); return c; }
    // a glint: hair-thin rays that thin out to nothing, a hot point in the middle, a breath of colour round it
    glow(30, [[0, ink[1], .5], [.4, ink[1], .16], [1, ink[1], 0]]);
    for (n = 0; n < 4; n++) {
      var L = n % 2 ? 40 : 62, w = n % 2 ? 1.5 : 2; g.save(); g.rotate(n * Math.PI / 2); r = g.createLinearGradient(0, 0, 0, -L); r.addColorStop(0, 'rgba(' + ink[0] + ',1)'); r.addColorStop(.16, 'rgba(' + ink[1] + ',.95)'); r.addColorStop(1, 'rgba(' + ink[1] + ',0)');
      g.fillStyle = r; g.beginPath(); g.moveTo(-w, 0); g.quadraticCurveTo(-.5, -L * .3, 0, -L); g.quadraticCurveTo(.5, -L * .3, w, 0); g.fill(); g.restore();
    }
    glow(9, [[0, ink[0], 1], [.45, ink[0], .95], [1, ink[1], 0]]);
    return c;
  }
  function sparks(cv, cx, cy) { // cx, cy: where the light comes from, in CSS pixels
    var g = cv.getContext('2d'), list = [], raf = 0, last = 0, feed = null, t0 = 0, dpr = Math.min(window.devicePixelRatio || 1, 1.5), W = window.innerWidth, H = window.innerHeight;
    if (!sprites) sprites = INKS.map(function (i) { return [sprite(i, false), sprite(i, true)]; });
    cv.width = W * dpr; cv.height = H * dpr;
    function frame(now) {
      raf = requestAnimationFrame(frame);
      var dt = Math.min(.05, (now - (last || now)) / 1000), i, n, p, a, q; last = now; if (!t0) t0 = now;
      if (feed) feed((now - t0) / 1000, dt);
      g.setTransform(1, 0, 0, 1, 0, 0); g.clearRect(0, 0, cv.width, cv.height);
      for (i = list.length - 1; i >= 0; i--) {
        p = list[i]; p.age += dt; q = p.age / p.life;
        if (q >= 1) { list[i] = list[list.length - 1]; list.pop(); continue; }
        if (p.age < 0) continue;
        p.vx += (p.x - cx) * p.pull * dt; p.vy += ((p.y - cy) * p.pull + p.fall) * dt; p.vx *= 1 - p.drag * dt; p.vy *= 1 - p.drag * dt; p.x += p.vx * dt; p.y += p.vy * dt; p.rot += p.spin * dt;
        a = q < .18 ? q / .18 : 1 - (q - .18) / .82; a *= p.star ? .7 + .3 * Math.sin(p.age * 17 + p.seed) : 1;
        var s = p.size * (p.star ? .35 + .65 * Math.sin(Math.PI * Math.min(1, q * 1.15)) : 1) * (1 + p.grow * q) * dpr, cs = Math.cos(p.rot) * s / 128, sn = Math.sin(p.rot) * s / 128, st = 1;
        if (p.streak) { st = Math.min(3.2, 1 + Math.sqrt(p.vx * p.vx + p.vy * p.vy) / 260); n = Math.atan2(p.vy, p.vx); cs = Math.cos(n) * s / 128; sn = Math.sin(n) * s / 128; } // fast dust draws out along its way
        g.globalAlpha = Math.max(0, a); g.setTransform(cs * st, sn * st, -sn, cs, p.x * dpr, p.y * dpr); g.drawImage(sprites[p.ink][p.star ? 1 : 0], -64, -64);
      }
    }
    return {
      add: function (x, y, o) { if (list.length < 420) list.push({ x: x, y: y, vx: o.vx || 0, vy: o.vy || 0, pull: o.pull || 0, fall: o.fall || 0, drag: o.drag || 0, size: o.size || 14, grow: o.grow || 0, life: o.life || .8, age: -(o.wait || 0), star: !!o.star, streak: !!o.streak, ink: o.ink || 0, rot: o.star ? (Math.random() - .5) * .24 : 0, spin: o.spin || 0, seed: Math.random() * 7 }); },
      run: function (fn) { feed = fn || null; if (!raf) { last = 0; raf = requestAnimationFrame(frame); } },
      stop: function () { cancelAnimationFrame(raf); raf = 0; list.length = 0; }
    };
  }
  window.__palSparks = sparks; sparks.sprite = function (ink, star) { return sprite(INKS[ink], star); }; // js/glint.js uses the same light

  // ---------------------------------------------------------------- the stage
  // the sun and the name share one block, centred on the seam; the sparks need the same measures, so they are set here.
  // Every picture is whole on both leaves and cut by the leaf's edge: shut, the two halves read as one.
  var CUTS = [0, .1138, .2365, .344, .4679, .5879, .7009, .7742, .8973, 1]; // between the letters (art/mark.py)
  function stage() {
    var W = window.innerWidth, H = window.innerHeight, tall = W / H < .82, s = tall ? Math.min(W * .84, H * .46) : Math.min(H * .5, W * .4), ww = Math.min(s * 1.3, W * .88), wh = ww * .145, gap = s * .07;
    return { W: W, H: H, tall: tall, s: s, ww: ww, wh: wh, cx: W / 2, cy: H / 2 - (gap + wh) / 2, wy: H / 2 - (gap + wh) / 2 + s / 2 + gap };
  }
  function build(full) {
    var el = document.createElement('div'), st = stage(), dpr = Math.min(window.devicePixelRatio || 1, 2);
    el.id = 'doors'; el.className = (full ? 'df' : 'dq') + (st.W / st.H < 1.3 || st.W / st.H > 2.25 ? ' d-cover' : '');
    el.setAttribute('aria-hidden', 'true');
    var px = function (k, v) { el.style.setProperty(k, v.toFixed(2) + 'px'); };
    px('--s', st.s); px('--ww', st.ww); px('--wh', st.wh); px('--cy', st.cy); px('--wy', st.wy);
    var dir = '/img/open/', big = st.s * dpr > 600 ? 992 : 520, word = dir + 'word-' + (st.ww * dpr > 1000 ? 1800 : 900) + '.webp', slab = dir + 'slab-' + (Math.max(st.W / 2, st.H * .77) * dpr > 850 ? 1400 : 760) + '.webp', name = '', i;
    var disc = dir + 'disc-' + big + '.webp', rays = dir + 'rays-' + big + '.webp';
    for (i = 0; i < 9; i++) name += '<b style="--n:' + i + ';left:' + (CUTS[i] * st.ww).toFixed(2) + 'px;width:' + ((CUTS[i + 1] - CUTS[i]) * st.ww).toFixed(2) + 'px;background-position:' + (-CUTS[i] * st.ww).toFixed(2) + 'px 0"></b>';
    el.style.setProperty('--word', 'url(' + word + ')'); el.style.setProperty('--disc', 'url(' + disc + ')'); el.style.setProperty('--rays', 'url(' + rays + ')');
    var leaf = function (side) {
      return '<div class="dl dl-' + side + '"><img class="d-slab" src="' + slab + '" alt="" decoding="sync"><div class="d-sun"><img class="d-rays" src="' + rays + '" alt="" decoding="sync"><img class="d-disc" src="' + disc + '" alt="" decoding="sync"><div class="d-shine"><i></i></div></div><div class="d-word">' + name + '<div class="d-shine"><i></i></div></div><i class="d-shade"></i></div>';
    };
    el.innerHTML = '<i class="d-light"></i><div class="d-cam">' + leaf('l') + leaf('r') + '</div><i class="d-seam"></i>' + (full ? '<i class="d-beams"></i>' : '') + '<canvas></canvas>' + (full ? '<i class="d-veil"></i><img class="d-pre" src="' + word + '" alt="">' : '');
    html.appendChild(el);
    el.sparks = sparks(el.querySelector('canvas'), st.cx, full ? st.cy : st.H / 2);
    return el;
  }

  // what glitters, and when (seconds from the start of the opening)
  function glitterFull(S) {
    var st = stage(), rnd = function (a, b) { return a + Math.random() * (b - a); }, k = st.W < 760 ? .55 : 1, owed = 0, i, R = st.s / 2, big = Math.max(.75, st.s / 460);
    var at = function (x, y, t, size, ink) { S.add(x, y, { star: true, size: size * big, life: rnd(.45, .75), wait: t, ink: ink, spin: rnd(-.2, .2) }); };
    // each ray throws a glint from its tip as it is struck, and a little dust outwards
    for (i = 0; i < 24; i++) {
      var a = i * Math.PI / 12 - Math.PI / 2, c = Math.cos(a), n = Math.sin(a), t = .16 + i * .026;
      if (i % 2 === 0) at(st.cx + c * R * .96, st.cy + n * R * .96, t, rnd(44, 84), i % 4 ? 0 : 1);
      S.add(st.cx + c * R, st.cy + n * R, { vx: c * rnd(60, 170), vy: n * rnd(60, 170), drag: 2.2, size: rnd(7, 15), life: rnd(.5, .9), wait: t, ink: i % 3 ? 0 : 1 });
    }
    for (i = 0; i < 9; i++) at(st.cx + ((CUTS[i] + CUTS[i + 1]) / 2 - .5) * st.ww + rnd(-.2, .2) * st.wh, st.wy + rnd(.15, .5) * st.wh, .66 + i * .045, rnd(38, 66), i % 2 ? 0 : 1); // the letters, as they land
    [[-.52, -.42], [.5, .4], [-.18, -.64], [.63, -.16], [-.34, .55]].forEach(function (p, j) { at(st.cx + p[0] * R, st.cy + p[1] * R, 1.12 + j * .07, rnd(70, 118), j % 2); }); // the ring, under the gleam
    return function (t, dt) {
      if (t < 1.34 || t > 2.85) return;
      var open = Math.max(0, Math.min(1, (t - 1.55) / 1.0)), rate = (t < 1.55 ? 130 : t < 2.35 ? 380 : 160) * k; owed += rate * dt;
      while (owed >= 1) {
        owed--; var y = rnd(-.5, .5) * st.H, x = rnd(-1, 1) * (4 + open * open * st.W * .3), star = Math.random() < .12, push = rnd(40, 320) * (.5 + open), b = Math.atan2(y * .6, x || .1);
        S.add(st.cx + x, st.H / 2 + y, { vx: Math.cos(b) * push + rnd(-60, 60), vy: Math.sin(b) * push * .7 + rnd(-70, 40), pull: 1.4 + open * 2.8, drag: .5, size: star ? rnd(48, 120) : 6 + 16 * Math.pow(Math.random(), 2.4), grow: 1.1, life: rnd(.6, 1.3), star: star, streak: !star, ink: Math.random() < .62 ? 0 : 1 + (Math.random() * 2 | 0) });
      }
    };
  }
  function glitterQuick(S) {
    var H = window.innerHeight, x = window.innerWidth / 2, n = window.innerWidth < 760 ? 34 : 64, rnd = function (a, b) { return a + Math.random() * (b - a); };
    while (n--) { var d = Math.random() < .5 ? -1 : 1, star = Math.random() < .14; S.add(x, rnd(.08, .92) * H, { vx: d * rnd(80, 620), vy: rnd(-90, 70), drag: 1.4, size: star ? rnd(44, 96) : rnd(6, 17), life: rnd(.4, .8), wait: rnd(0, .16), star: star, streak: !star, ink: Math.random() < .6 ? 0 : 1 }); }
  }

  // ---------------------------------------------------------------- closing: the leaves meet, then fn runs
  function shut(fn) {
    if (html.getAttribute('data-doors') === 'shut') return;
    if (cur) cur.done();
    var el = build(false);
    html.setAttribute('data-doors', 'shut');
    setTimeout(function () { fn(el); }, CLOSE);
  }
  function clear() { html.removeAttribute('data-doors'); var el; while ((el = document.getElementById('doors'))) { if (el.sparks) el.sparks.stop(); el.parentNode.removeChild(el); } }

  // ---------------------------------------------------------------- opening
  function open(full, hold, el) {
    if (cur) cur.done();
    el = el || build(full);
    var state = 'wait', timers = [], told = false;
    var later = function (fn, ms) { timers.push(setTimeout(fn, ms)); };
    var tell = function () { if (told) return; told = true; try { window.dispatchEvent(new Event('pal:intro-open')); } catch (e) { /* old browser */ } };
    html.setAttribute('data-doors', full ? 'full' : 'quick');
    function done() {
      if (state === 'done') return;
      state = 'done'; if (cur === me) cur = null;
      while (timers.length) clearTimeout(timers.pop());
      INPUT.forEach(function (n) { window.removeEventListener(n, skip, true); });
      clear(); tell();
    }
    function skip() { if (state === 'skip' || state === 'done') return; state = 'skip'; html.setAttribute('data-doors', 'skip'); tell(); later(done, 260); }
    function go() {
      if (state !== 'wait') return;
      state = 'play';
      html.setAttribute('data-doors', full ? 'full go' : 'quick go');
      el.sparks.run((full ? glitterFull : glitterQuick)(el.sparks));
      later(tell, full ? 1750 : 120);
      later(done, full ? 3450 : 900);
    }
    INPUT.forEach(function (n) { window.addEventListener(n, skip, { capture: true, passive: true }); });
    var me = { done: done, state: function () { return state; } };
    cur = me;
    var imgs = [].slice.call(el.querySelectorAll('img')), left = imgs.length + 1, one = function () { if (--left === 0) requestAnimationFrame(function () { requestAnimationFrame(go); }); };
    if (full) { var need = 1, shown = function () { if (--need === 0) el.className += ' seen'; }; var first = imgs[0]; if (first.decode) first.decode().then(shown, function () {}); else shown(); } // the shut doors show at once, before the page behind them is ready
    if (hold) return;
    // swing once the stonework and the page behind it are there; without them in time, just show the page
    imgs.forEach(function (im) { if (im.decode) im.decode().then(one, full ? function () {} : one); else one(); });
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', one); else one();
    later(function () { if (state === 'wait') (full ? skip : go)(); }, full ? 3000 : 1600);
  }
  window.__palIntro = function () { return !!cur && (cur.state() === 'play' || cur.state() === 'wait'); };

  // behind the doors: straight to the section, as the link would have, with its own history entry
  function jumpTo(el, hash) {
    var was = html.style.scrollBehavior;
    html.style.scrollBehavior = 'auto';
    try { el.scrollIntoView({ block: 'start', behavior: 'instant' }); } catch (e) { el.scrollIntoView(true); }
    html.style.scrollBehavior = was;
    try { if (location.hash !== hash) history.pushState(history.state, '', hash); } catch (e) { /* the address keeps its old part */ }
  }

  // ---------------------------------------------------------------- links
  if (able) {
    document.addEventListener('click', function (e) {
      var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
      if (!a || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      if ((a.target && a.target !== '_self') || a.hasAttribute('download')) return;
      var url;
      try { url = new URL(a.href, location.href); } catch (err) { return; }
      if (url.origin !== location.origin || /^\/api\//.test(url.pathname) || /\.(json|xml|txt|png|jpe?g|webp|svg|pdf|mp4|mjs)$/i.test(url.pathname)) return;
      var here = location.pathname.replace(/\/index\.html$/, '/'), there = url.pathname.replace(/\/index\.html$/, '/');
      if (there === here && url.search === location.search) {
        if (!url.hash || url.hash === '#' || !a.closest('header, nav')) return; // elsewhere it scrolls as it always did
        var el = document.getElementById(decodeURIComponent(url.hash.slice(1)));
        if (!el) return;
        e.preventDefault();
        shut(function (d) { jumpTo(el, url.hash); open(false, false, d); });
        return;
      }
      e.preventDefault();
      shut(function () { store('pal:gate', String(Date.now())); location.assign(url.href); });
      setTimeout(function () { if (html.getAttribute('data-doors') === 'shut') clear(); }, 9000); // the next page never came
    });
    window.addEventListener('pageshow', function (e) { if (e.persisted) clear(); }); // back to a page kept in memory
  }

  // ---------------------------------------------------------------- arriving
  var gateAt = Number(store('pal:gate') || 0);
  store('pal:gate', null);
  var m = /[?&]intro(?:=(\w+))?(?:&|$)/.exec(location.search), force = m ? (m[1] || 'play') : null;
  var nav = force ? force === 'nav' : (gateAt > 0 && Date.now() - gateAt < 6000);
  if (!able || (document.visibilityState && document.visibilityState !== 'visible')) return;
  if (!force && !nav && (!landing || location.hash || store('pal:intro') === '1' || navigator.webdriver)) return;
  store('pal:intro', '1');
  open(!nav, force === 'hold');
})();

// copy the token's contract address
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-ca]'); if (!b) return;
  let ok = false; try { await navigator.clipboard.writeText(b.dataset.ca); ok = true; } catch { const c = b.parentElement.querySelector('code'), r = document.createRange(); r.selectNodeContents(c); const s = getSelection(); s.removeAllRanges(); s.addRange(r); try { ok = document.execCommand('copy'); } catch { /* the address stays selected */ } }
  b.textContent = ok ? 'Copied' : 'Selected'; clearTimeout(b.t); b.t = setTimeout(() => { b.textContent = 'Copy'; }, 1600);
});
