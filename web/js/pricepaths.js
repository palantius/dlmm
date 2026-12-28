// pricepaths.js: market prices of Robinhood Chain tokens read from their Uniswap v3 pools (spot, no fees), along the
// paths in data/price-paths.json (tools/price-paths.mjs). One Multicall3 read prices every token. No DOM, works in node too.
//   priceTable(request, paths) -> { eth: { address -> ETH per whole token | null }, ethUsd, reads, failed, at }
// A path runs from the token to WETH: token -> WETH, or token -> USDG -> WETH. WETH's own path is empty (1 ETH).
import { readContract } from './dlmm/index.js';

export const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';
const SLOT0 = '0x3850c7bd'; // UniswapV3Pool.slot0(): sqrtPriceX96 is the first word
const Q96 = 2 ** 96;
const lower = (a) => String(a || '').toLowerCase();
const ordered = (a, b) => (BigInt(a) < BigInt(b) ? [a, b] : [b, a]);

/** The pool reads behind every path, one per pool, the ETH/USD pool first. */
function reads(paths) {
  const m = new Map([[lower(paths.ethUsdPool), { target: paths.ethUsdPool, callData: SLOT0 }]]);
  for (const t of Object.values(paths.tokens)) {
    for (const h of t.path) if (!m.has(lower(h.pool))) m.set(lower(h.pool), { target: h.pool, callData: SLOT0 });
  }
  return m;
}

/** Whole tokenOut per whole tokenIn at one pool's spot price (h: { pool, c0, c1, in }). */
function hopRate(h, sqrt, dec) {
  const s = sqrt.get(lower(h.pool));
  if (!s) return null;
  const d0 = dec[lower(h.c0)], d1 = dec[lower(h.c1)];
  if (d0 == null || d1 == null) return null;
  const r = Number(s) / Q96;
  const oneIn0 = r * r * 10 ** (d0 - d1); // whole token1 per whole token0
  if (!(oneIn0 > 0) || !Number.isFinite(oneIn0)) return null;
  return lower(h.in) === lower(h.c0) ? oneIn0 : 1 / oneIn0;
}

/** ETH per whole token along a path that ends in WETH; an empty path (WETH) is 1. */
export function pathEth(path, sqrt, dec) {
  let eth = 1;
  for (const h of path || []) {
    const rate = hopRate(h, sqrt, dec);
    if (rate == null) return null;
    eth *= rate;
  }
  return Number.isFinite(eth) && eth > 0 ? eth : null;
}

export async function priceTable(request, paths, blockTag = 'latest') {
  const m = reads(paths);
  const keys = [...m.keys()];
  const calls = [...m.values()].map((c) => ({ target: c.target, allowFailure: true, callData: c.callData }));
  const res = await readContract(request, { address: MULTICALL3, contract: 'Multicall3', name: 'aggregate3', args: [calls], blockTag });
  const sqrt = new Map();
  let failed = 0;
  res.forEach((r, i) => {
    const v = r.success && r.returnData.length >= 66 ? BigInt(r.returnData.slice(0, 66)) : 0n;
    if (v > 0n) sqrt.set(keys[i], v); else failed++;
  });
  const eth = {};
  for (const [a, t] of Object.entries(paths.tokens)) eth[a] = pathEth(t.path, sqrt, paths.decimals);
  // USDG per WETH at the WETH/USDG pool
  const [c0, c1] = ordered(paths.weth, paths.usdg);
  const ethUsd = hopRate({ pool: paths.ethUsdPool, c0, c1, in: paths.weth }, sqrt, paths.decimals);
  return { eth, ethUsd, reads: keys.length, failed, at: Date.now() };
}
