// refprice.js: the price a new pool's starting price is checked against on /create. A Palantius pool of the same
// pair (another bin step) with liquidity on both sides wins; otherwise Robinhood Chain's Uniswap v3 pools along
// data/price-paths.json (js/pricepaths.js).
//   refPrice(X, Y, { fresh }) -> { price (Y per whole X), source: 'palantius' | 'pools', binStep?, thin, at } | null
import { request, live, pairs, view } from './chain.js';
import { priceTable } from './pricepaths.js';

const TTL = 15000;
const lower = (a) => String(a || '').toLowerCase();
let pathsP = null;
const getPaths = () => (pathsP ||= fetch('/data/price-paths.json', { cache: 'no-cache' }).then((r) => r.json()).catch(() => { pathsP = null; return null; }));

// one cache entry per source, each a promise so pages that ask twice share one read
const cache = { table: { at: 0, p: null }, pairs: { at: 0, p: null } };
function cached(key, fresh, load) {
  const c = cache[key];
  if (!fresh && c.p && Date.now() - c.at < TTL) return c.p;
  c.at = Date.now();
  c.p = load().catch(() => { c.at = 0; return null; });
  return c.p;
}
const table = (fresh) => cached('table', fresh, async () => { const p = await getPaths(); return p ? priceTable(request, p) : null; });
const ownPairs = (fresh) => cached('pairs', fresh, async () => ((await live()) ? (await pairs()).map(view) : []));

async function fromPalantius(X, Y, fresh) {
  const list = await ownPairs(fresh);
  let best = null;
  for (const v of list || []) {
    if (!(v.reserveX > 0n && v.reserveY > 0n) || !(v.price > 0)) continue;
    const same = lower(v.tokenX.token) === lower(X.a) && lower(v.tokenY.token) === lower(Y.a);
    const flip = lower(v.tokenX.token) === lower(Y.a) && lower(v.tokenY.token) === lower(X.a);
    if (!same && !flip) continue;
    const price = same ? v.price : 1 / v.price;
    const depthY = same ? v.tvlY : v.tvlY * price; // liquidity counted in Y
    if (!best || depthY > best.depthY) best = { price, depthY, binStep: Number(v.binStep), source: 'palantius', thin: false };
  }
  return best;
}

export async function refPrice(X, Y, { fresh = false } = {}) {
  if (!X || !Y) return null;
  const [own, t, paths] = await Promise.all([fromPalantius(X, Y, fresh).catch(() => null), table(fresh), getPaths()]);
  if (own) return { ...own, at: Date.now() };
  if (!t || !paths) return null;
  const ex = t.eth[lower(X.a)], ey = t.eth[lower(Y.a)];
  if (!(ex > 0) || !(ey > 0)) return null;
  const thin = !!(paths.tokens[lower(X.a)]?.thin || paths.tokens[lower(Y.a)]?.thin);
  return { price: ex / ey, source: 'pools', thin, at: t.at };
}

/** A price as plain decimal text with about six significant digits (never 1e-7 notation), for the price field. */
export function plain(p) {
  if (!(p > 0) || !Number.isFinite(p)) return '';
  const dp = Math.min(20, Math.max(0, 5 - Math.floor(Math.log10(p))));
  const s = p.toFixed(dp);
  return s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s;
}
