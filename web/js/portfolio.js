// Portfolio (/portfolio): the connected wallet's liquidity in every Palantius pool (the lens, pool by pool).
import { connectWallet, wallet } from './shell.js';
import { $, esc, pairImg } from './util.js';
import { live, dep, read, pairs, view, sym, logoOf, fmt, toNum, fmtPrice, why, me } from './chain.js';
import { priceFromId } from './dlmm/index.js';

const box = $('#pf');
const lg = (t) => ({ ...t, logo: logoOf(t) || '/brand/sun-96.webp' });

async function load() {
  if (!(await live())) { box.innerHTML = '<div class="panel empty"><b>The contracts are not live yet</b>Your positions show here once Palantius opens on Robinhood Chain. <a href="/app">See the pairs ready to open</a></div>'; return; }
  const a = me();
  if (!a) { box.innerHTML = '<div class="panel empty"><b>Connect a wallet</b>to see your liquidity.<br><br><button class="btn btn-fire" id="pf-c" type="button">Connect wallet</button></div>'; $('#pf-c').onclick = () => connectWallet(); return; }
  box.innerHTML = '<div class="panel empty"><span class="skel"></span></div>';
  try {
    const D = await dep(), ps = (await pairs()).map(view), out = [];
    for (let i = 0; i < ps.length; i += 4) { // a few pools at a time: the public node is rate limited
      const part = await Promise.all(ps.slice(i, i + 4).map(async (p) => {
        const r = await read(D.lens, 'PalantiusLens', 'getUserBinsAround', [p.pair, a, 500, 500]);
        const held = r.bins.filter((b) => BigInt(b.balance) > 0n);
        return held.length ? { p, held } : null;
      }));
      out.push(...part.filter(Boolean));
    }
    if (!out.length) { box.innerHTML = '<div class="panel empty"><b>No liquidity yet</b>Pick a pool and add liquidity in your own shape. <a href="/app">See the pools</a></div>'; return; }
    box.innerHTML = '<div class="pos-list">' + out.map(({ p, held }) => {
      const sx = held.reduce((s, b) => s + BigInt(b.amountX), 0n), sy = held.reduce((s, b) => s + BigInt(b.amountY), 0n);
      const ids = held.map((b) => Number(b.id)), lo = Math.min(...ids), hi = Math.max(...ids), inR = p.activeId >= lo && p.activeId <= hi;
      const px = (id) => fmtPrice(priceFromId(id, p.binStep, p.x.d, p.y.d));
      return `<a class="panel pos" href="/pool/${p.pair}"><div class="pr" style="display:flex;align-items:center;gap:12px">${pairImg(lg(p.x), lg(p.y), 32)}<div><b>${esc(sym(p.x))} / ${esc(sym(p.y))}</b><br><small class="dim">bin step ${p.binStep}, ${held.length} bins</small></div></div>
        <span class="num">${px(lo)} to ${px(hi)}<small>range, ${esc(sym(p.y))}</small></span>
        <span class="num">${fmt(sx, p.x.d, 3)} ${esc(sym(p.x))}<small>+ ${fmt(sy, p.y.d, 3)} ${esc(sym(p.y))}</small></span>
        <span class="num">${fmtPrice(toNum(sx, p.x.d) * p.price + toNum(sy, p.y.d))}<small>value, ${esc(sym(p.y))}</small></span>
        <span class="chip-s ${inR ? 'hot' : ''}">${inR ? 'Earning' : 'Out of range'}</span></a>`;
    }).join('') + '</div>';
  } catch (e) { box.innerHTML = `<div class="panel empty"><b>Could not load your positions</b>${esc(why(e))}</div>`; }
}
wallet.onChange(load);
load();
