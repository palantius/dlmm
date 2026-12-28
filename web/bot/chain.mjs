// The bot's link to Palantius on Robinhood Chain (chain 4663, gas coin ETH): pairs and bins through PalantiusLens, quotes
// through LBQuoter, swaps, deposits and withdrawals through LBRouter, new pairs through LBFactory, and plain ETH and
// ERC-20 transfers. Addresses come from ../data/deployments.json (written at launch; DEPLOYMENTS_FILE points a test at
// another record). ABIs, LB's bin and price math, the Spot / Curve / Bid-Ask shapes and the router's tuples come from
// the site's own modules in ../js/dlmm (the code the pool page runs); nothing of LB's math is rewritten here.
//
// Reads go through a fallback list of RPCs. Writes are simulated first (a revert becomes a plain sentence), then signed
// with the user's bot wallet and sent with the node's gas estimate plus a margin through an RPC that takes
// transactions: the site's /api/rpc proxy is read-only, so it is only ever used for reads.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  createPublicClient, createWalletClient, http, fallback, defineChain, parseAbi, decodeErrorResult, decodeEventLog,
  BaseError, ContractFunctionRevertedError, getAddress, keccak256, encodeAbiParameters, pad, toHex, maxUint256,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { ABI } from '../js/dlmm/abi.js';
import { price128ToPrice, unpackAmounts } from '../js/dlmm/math.js';
import { swapPath } from '../js/dlmm/calls.js';
import { TOKENS } from '../js/tokens.js';

/* ------------------------------------------------------------------ the deployment */
const DEP_FILE = process.env.DEPLOYMENTS_FILE ? resolve(process.env.DEPLOYMENTS_FILE) : new URL('../data/deployments.json', import.meta.url);
const DEP = JSON.parse(readFileSync(DEP_FILE, 'utf8'));
export const CHAIN_ID = 4663;
export const LIVE = DEP.launched === true && Number(DEP.chainId) === CHAIN_ID && /^0x[0-9a-fA-F]{40}$/.test(DEP.lens || '');
const addr = (a, d = '0x0000000000000000000000000000000000000000') => getAddress(/^0x[0-9a-fA-F]{40}$/.test(a || '') ? a : d);
export const FACTORY = addr(DEP.factory);
export const ROUTER = addr(DEP.router);
export const QUOTER = addr(DEP.quoter);
export const LENS = addr(DEP.lens);
/** WETH: the router's wrapped native coin, and a quote asset */
export const WETH = addr(DEP.wnative, '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73');
export const MULTICALL = addr(DEP.multicall3, '0xcA11bde05977b3631167028862bE2a173976CA11');
/** the quote assets a pool can be priced in (LBFactory's whitelist at launch: WETH and USDG) */
export const QUOTES = (DEP.quoteAssets || []).map((q) => ({ a: getAddress(q.address), s: q.symbol, d: Number(q.decimals) }));
/** the bin-step presets: binStep, base fee and max fee (1e18 = 100%) */
export const PRESETS = (DEP.presets || []).map((p) => ({ binStep: Number(p.binStep), baseFee: BigInt(p.baseFee), maxFee: BigInt(p.maxFee), isOpen: !!p.isOpen, protocolShare: Number(p.protocolShare) }));
export const EXPLORER = 'https://robinhoodchain.blockscout.com';

export const RPCS = (process.env.RPC || 'https://rpc.mainnet.chain.robinhood.com,https://palantius.app/api/rpc').split(',').map((s) => s.trim()).filter(Boolean);
const SEND_RPCS = (() => {
  const own = (process.env.SEND_RPC || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (own.length) return own;
  const direct = RPCS.filter((u) => !/\/api\/rpc\b/.test(u)); // the site's proxy refuses eth_sendRawTransaction
  return direct.length ? direct : RPCS;
})();

export const chain = defineChain({
  id: CHAIN_ID, name: 'Robinhood Chain', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: RPCS } }, blockExplorers: { default: { name: 'Blockscout', url: EXPLORER } },
  contracts: { multicall3: { address: MULTICALL } },
});
const transport = (urls) => (urls.length > 1
  ? fallback(urls.map((u) => http(u, { retryCount: 1, timeout: 20_000 })), { rank: false, retryCount: 2 })
  : http(urls[0], { retryCount: 3, timeout: 20_000 }));
export const pub = createPublicClient({ chain, transport: transport(RPCS), pollingInterval: 1_000 });

const LENS_ABI = ABI.PalantiusLens, ROUTER_ABI = ABI.LBRouter, QUOTER_ABI = ABI.LBQuoter, FACTORY_ABI = ABI.LBFactory, PAIR_ABI = ABI.LBPair;
export const ERC20_ABI = ABI.ERC20;
// LB v2.2's errors (contracts/src), so a revert reads as a sentence; IERC20 parameters are plain addresses here
const ERRORS_ABI = parseAbi([
  'error LBRouter__InsufficientAmountOut(uint256 amountOutMin, uint256 amountOut)',
  'error LBRouter__AmountSlippageCaught(uint256 amountXMin, uint256 amountX, uint256 amountYMin, uint256 amountY)',
  'error LBRouter__IdSlippageCaught(uint256 activeIdDesired, uint256 idSlippage, uint256 activeId)',
  'error LBRouter__DeadlineExceeded(uint256 deadline, uint256 currentTimestamp)',
  'error LBRouter__PairNotCreated(address tokenX, address tokenY, uint256 binStep)',
  'error LBRouter__WrongTokenOrder()',
  'error LBRouter__WrongNativeLiquidityParameters(address tokenX, address tokenY, uint256 amountX, uint256 amountY, uint256 msgValue)',
  'error LBRouter__InvalidTokenPath(address wrongToken)',
  'error LBRouter__FailedToSendNATIVE(address recipient, uint256 amount)',
  'error LBRouter__BrokenSwapSafetyCheck()',
  'error LBRouter__LengthsMismatch()',
  'error LBRouter__IdOverflows(int256 id)',
  'error LBRouter__IdDesiredOverflows(uint256 idDesired, uint256 idSlippage)',
  'error LBRouter__MaxAmountInExceeded(uint256 amountInMax, uint256 amountIn)',
  'error LBRouter__TooMuchTokensIn(uint256 excess)',
  'error LBRouter__WrongAmounts(uint256 amount, uint256 reserve)',
  'error LBRouter__SwapOverflows(uint256 id)',
  'error LBRouter__SenderIsNotWNATIVE()',
  'error LBPair__ZeroShares(uint24 id)',
  'error LBPair__ZeroAmount(uint24 id)',
  'error LBPair__ZeroAmountsOut(uint24 id)',
  'error LBPair__OutOfLiquidity()',
  'error LBPair__InsufficientAmountIn()',
  'error LBPair__InsufficientAmountOut()',
  'error LBPair__MaxTotalFeeExceeded()',
  'error LBPair__AddressZero()',
  'error LBPair__InvalidInput()',
  'error LBFactory__LBPairAlreadyExists(address tokenX, address tokenY, uint256 binStep)',
  'error LBFactory__QuoteAssetNotWhitelisted(address quoteAsset)',
  'error LBFactory__PresetIsLockedForUsers(address user, uint256 binStep)',
  'error LBFactory__BinStepHasNoPreset(uint256 binStep)',
  'error LBFactory__IdenticalAddresses(address token)',
  'error LBFactory__AddressZero()',
  'error LBToken__SpenderNotApproved(address from, address spender)',
  'error LBToken__BurnExceedsBalance(address from, uint256 id, uint256 amount)',
  'error LBToken__TransferExceedsBalance(address from, uint256 id, uint256 amount)',
  'error LBToken__AddressThisOrZero()',
  'error LBToken__InvalidLength()',
  'error BinHelper__CompositionFactorFlawed(uint24 id)',
  'error BinHelper__LiquidityOverflow()',
  'error BinHelper__MaxLiquidityPerBinExceeded()',
  'error TokenHelper__TransferFailed()',
  'error PalantiusLens__NotAPalantiusPair(address pair)',
  'error PalantiusLens__InvalidRange()',
  'error PalantiusLens__RangeTooLarge()',
  'error LBQuoter_InvalidLength()',
  'error ERC20InsufficientBalance(address sender, uint256 balance, uint256 needed)',
  'error ERC20InsufficientAllowance(address spender, uint256 allowance, uint256 needed)',
]);

const ZERO = '0x0000000000000000000000000000000000000000';
export const plain = (message, extra = {}) => Object.assign(new Error(message), { plain: true, ...extra });
const read = (address, abi, functionName, args = []) => pub.readContract({ address, abi, functionName, args });
export const isWeth = (a) => !!a && String(a).toLowerCase() === WETH.toLowerCase();

/* ------------------------------------------------------------------ tokens */
// js/tokens.js is the site's token list: WETH, USDG and the Robinhood stock tokens, with their real symbols and decimals
export const LISTED = TOKENS.map((t) => ({ a: getAddress(t.a), s: t.s, d: Number(t.d), n: t.n }));
const LISTED_BY = new Map(LISTED.map((t) => [t.a.toLowerCase(), t]));
const metaCache = new Map();
/** a token's { a, s, d }: from the list when listed, else read from the chain once */
export function tokenMeta(address) {
  const a = getAddress(address);
  const hit = LISTED_BY.get(a.toLowerCase());
  if (hit) return Promise.resolve({ a, s: hit.s, d: hit.d });
  if (!metaCache.has(a)) {
    const p = (async () => {
      const [d, s] = await Promise.all([read(a, ERC20_ABI, 'decimals'), read(a, ERC20_ABI, 'symbol').catch(() => 'TOKEN')]);
      return { a, s: String(s).replace(/\s+/g, '').slice(0, 16) || 'TOKEN', d: Number(d) };
    })();
    p.catch(() => metaCache.delete(a));
    metaCache.set(a, p);
  }
  return metaCache.get(a);
}

/* ------------------------------------------------------------------ pairs */
function pairView(p, index = null) {
  const x = { a: getAddress(p.tokenX.token), s: String(p.tokenX.symbol), d: Number(p.tokenX.decimals) };
  const y = { a: getAddress(p.tokenY.token), s: String(p.tokenY.symbol), d: Number(p.tokenY.decimals) };
  for (const t of [x, y]) { const l = LISTED_BY.get(t.a.toLowerCase()); if (l) t.s = l.s; }
  return {
    pair: getAddress(p.pair), x, y, binStep: Number(p.binStep), activeId: Number(p.activeId), price128: BigInt(p.activePrice128),
    price: price128ToPrice(p.activePrice128, x.d, y.d), reserveX: BigInt(p.reserveX), reserveY: BigInt(p.reserveY),
    fees: { baseFee: BigInt(p.fees.baseFee), variableFee: BigInt(p.fees.variableFee), totalFee: BigInt(p.fees.totalFee), protocolShare: Number(p.fees.protocolShare) },
    ignored: !!p.ignoredForRouting, index,
  };
}
const pairsCache = { list: [], at: 0, busy: null };
/** every Palantius pair through the lens, oldest first (the lens pages by 100) */
export async function allPairs(maxAgeMs = 30_000) {
  if (pairsCache.at && Date.now() - pairsCache.at < maxAgeMs) return pairsCache.list;
  if (pairsCache.busy) return pairsCache.busy;
  pairsCache.busy = (async () => {
    const out = [];
    for (let start = 0; ; start += 100) {
      const [list, total] = await read(LENS, LENS_ABI, 'getPairs', [BigInt(start), 100n]);
      list.forEach((p, i) => out.push(pairView(p, start + i)));
      if (out.length >= Number(total) || !list.length) break;
    }
    pairsCache.list = out;
    pairsCache.at = Date.now();
    return out;
  })().finally(() => { pairsCache.busy = null; });
  return pairsCache.busy;
}
/** one pair, read fresh */
export async function pairAt(address) {
  const p = pairView(await read(LENS, LENS_ABI, 'getPair', [getAddress(address)]));
  p.index = pairsCache.list.find((q) => q.pair === p.pair)?.index ?? null;
  return p;
}
/** LBFactory's pair for (tokenX, tokenY, binStep) in either order, or null */
export async function pairFor(tokenA, tokenB, binStep) {
  const r = await read(FACTORY, FACTORY_ABI, 'getLBPairInformation', [tokenA, tokenB, BigInt(binStep)]);
  return r.LBPair && r.LBPair !== ZERO ? getAddress(r.LBPair) : null;
}
export const openBinSteps = async () => (await read(FACTORY, FACTORY_ABI, 'getOpenBinSteps')).map(Number);
export const isQuoteAsset = (t) => read(FACTORY, FACTORY_ABI, 'isQuoteAsset', [t]);

const binOf = (b) => ({ id: Number(b.id), x: BigInt(b.reserveX), y: BigInt(b.reserveY), supply: BigInt(b.totalSupply) });
/** the bins `left` below and `right` above the active bin */
export async function binsAround(pair, left, right) {
  const [activeId, bins] = await read(LENS, LENS_ABI, 'getBinsAround', [pair, left, right]);
  return { activeId: Number(activeId), bins: bins.map(binOf) };
}
const userBinOf = (b) => ({ id: Number(b.id), balance: BigInt(b.balance), supply: BigInt(b.totalSupply), amountX: BigInt(b.amountX), amountY: BigInt(b.amountY) });
/** the bins of `pair` where `who` holds shares, between two ids (any width; the lens reads 1001 ids per call) */
export async function userBins(pair, who, fromId, toId) {
  const out = [];
  for (let s = fromId; s <= toId; s += 1001) out.push(...(await read(LENS, LENS_ABI, 'getUserBins', [pair, who, s, Math.min(toId, s + 1000)])).map(userBinOf));
  return out;
}

// bins each side of the price the lens scans for positions (the site's portfolio uses the same). env LENS_AROUND is for
// fork tests only: on a fresh fork every bin is a storage read from the chain, so a narrow scan keeps them quick.
const AROUND = Number(process.env.LENS_AROUND) > 0 ? Math.min(500, Number(process.env.LENS_AROUND)) : 500;
async function chunked(contracts, size = 4, parallel = 2) {
  const out = new Array(contracts.length);
  const parts = [];
  for (let i = 0; i < contracts.length; i += size) parts.push(i);
  for (let k = 0; k < parts.length; k += parallel) {
    await Promise.all(parts.slice(k, k + parallel).map(async (i) => {
      const r = await pub.multicall({ contracts: contracts.slice(i, i + size), allowFailure: true });
      r.forEach((x, j) => { out[i + j] = x; });
    }));
  }
  return out;
}
/**
 * Every Palantius position of `who`: the lens scans 500 bins each side of each pool's price, plus the bin ranges the
 * bot remembers for this wallet ({ pair: [lo, hi] }) so a position is still found after the price runs far from it.
 * -> [{ p, bins, lo, hi, sx, sy, activeId, inRange }], one per pool with shares
 */
export async function positionsOf(who, remembered = {}) {
  const ps = await allPairs(5_000);
  const jobs = ps.map((p) => ({ p, c: { address: LENS, abi: LENS_ABI, functionName: 'getUserBinsAround', args: [p.pair, who, AROUND, AROUND] } }));
  for (const [pa, r] of Object.entries(remembered || {})) {
    const p = ps.find((q) => q.pair.toLowerCase() === pa.toLowerCase());
    if (!p || !Array.isArray(r)) continue;
    for (let s = r[0]; s <= r[1]; s += 1001) jobs.push({ p, c: { address: LENS, abi: LENS_ABI, functionName: 'getUserBins', args: [p.pair, who, s, Math.min(r[1], s + 1000)] } });
  }
  const res = await chunked(jobs.map((j) => j.c));
  const byPair = new Map();
  res.forEach((r, i) => {
    const { p, c } = jobs[i];
    if (!r || r.status !== 'success') return;
    const e = byPair.get(p.pair) || { p, bins: new Map(), activeId: p.activeId };
    const list = c.functionName === 'getUserBinsAround' ? r.result[1] : r.result;
    if (c.functionName === 'getUserBinsAround') e.activeId = Number(r.result[0]);
    for (const b of list) { const u = userBinOf(b); if (u.balance > 0n) e.bins.set(u.id, u); }
    byPair.set(p.pair, e);
  });
  const out = [];
  for (const e of byPair.values()) {
    if (!e.bins.size) continue;
    const bins = [...e.bins.values()].sort((a, b) => a.id - b.id);
    const lo = bins[0].id, hi = bins[bins.length - 1].id;
    const sx = bins.reduce((s, b) => s + b.amountX, 0n), sy = bins.reduce((s, b) => s + b.amountY, 0n);
    out.push({ p: { ...e.p, activeId: e.activeId }, bins, lo, hi, sx, sy, activeId: e.activeId, inRange: e.activeId >= lo && e.activeId <= hi });
  }
  return out;
}

/**
 * One pool for the agent (agent.mjs), read strictly: the pair now and every bin of it where `who` holds shares (500
 * each side of the price, plus the remembered range [lo, hi]). Unlike positionsOf, a failed read throws: the agent
 * must never take "could not read" for "holds nothing". -> { p, bins } (bins sorted, balance > 0 only)
 */
export async function positionIn(who, pair, remembered) {
  const p = await pairAt(pair);
  const calls = [{ address: LENS, abi: LENS_ABI, functionName: 'getUserBinsAround', args: [p.pair, who, AROUND, AROUND] }];
  if (Array.isArray(remembered)) for (let s = remembered[0]; s <= remembered[1]; s += 1001) calls.push({ address: LENS, abi: LENS_ABI, functionName: 'getUserBins', args: [p.pair, who, s, Math.min(remembered[1], s + 1000)] });
  const res = await pub.multicall({ contracts: calls, allowFailure: false });
  const bins = new Map();
  res.forEach((r, i) => { for (const b of i === 0 ? r[1] : r) { const u = userBinOf(b); if (u.balance > 0n) bins.set(u.id, u); } });
  return { p: { ...p, activeId: Number(res[0][0]) }, bins: [...bins.values()].sort((a, b) => a.id - b.id) };
}

/* ------------------------------------------------------------------ prices in ETH */
/** raw `a` -> raw `b` at the active-bin price of the deepest a/b pool, or null when there is none */
function hop(a, b, raw, ps) {
  let best = null, depth = -1n;
  for (const p of ps) {
    let d;
    if (p.x.a === a && p.y.a === b) d = p.reserveY + ((p.reserveX * p.price128) >> 128n);
    else if (p.x.a === b && p.y.a === a) d = p.reserveX + (p.price128 > 0n ? (p.reserveY << 128n) / p.price128 : 0n);
    else continue;
    if (d > depth) { best = p; depth = d; }
  }
  if (!best || best.price128 === 0n) return null;
  return best.x.a === a ? (raw * best.price128) >> 128n : (raw << 128n) / best.price128;
}
/** raw units of `token` in wei of ETH at Palantius's pool prices (direct, or one hop through a quote asset), or null */
export function spotEth(token, raw, ps) {
  const a = getAddress(token);
  if (isWeth(a)) return raw;
  const direct = hop(a, WETH, raw, ps);
  if (direct !== null) return direct;
  for (const q of QUOTES) {
    if (isWeth(q.a) || q.a === a) continue;
    const mid = hop(a, q.a, raw, ps);
    if (mid === null) continue;
    const v = hop(q.a, WETH, mid, ps);
    if (v !== null) return v;
  }
  return null;
}

/* ------------------------------------------------------------------ quotes */
/** LBQuoter on one route: -> { route, pairs, binSteps, amounts, virtual, fees } */
export async function quotePath(route, amountIn) {
  const q = await read(QUOTER, QUOTER_ABI, 'findBestPathFromAmountIn', [route, amountIn]);
  return {
    route: q.route.map((a) => getAddress(a)), pairs: q.pairs.map((a) => getAddress(a)), binSteps: q.binSteps.map(Number), versions: q.versions.map(Number),
    amounts: q.amounts.map(BigInt), virtual: q.virtualAmountsWithoutSlippage.map(BigInt), fees: q.fees.map(BigInt),
  };
}
/**
 * The best Palantius quote for `amountIn` of token `tin` into `tout` (addresses; ETH is WETH here): the direct route
 * and every one-hop route through a quote asset, through LBQuoter.findBestPathFromAmountIn. -> null when no pool fills
 * it, else { ...quotePath, amountOut, virtualOut, feeFrac (0..1 of the input), impact (0..1) }
 */
export async function bestQuote(tin, tout, amountIn) {
  const a = getAddress(tin), b = getAddress(tout);
  const routes = [[a, b], ...QUOTES.map((q) => q.a).filter((q) => q !== a && q !== b).map((q) => [a, q, b])];
  const got = await Promise.allSettled(routes.map((r) => quotePath(r, amountIn)));
  let best = null;
  for (const g of got) {
    if (g.status !== 'fulfilled') continue;
    const q = g.value, out = q.amounts.at(-1);
    if (out > 0n && q.pairs.every((p) => p !== ZERO) && (!best || out > best.amounts.at(-1))) best = q;
  }
  if (!best) return null;
  const amountOut = best.amounts.at(-1), virtualOut = best.virtual.at(-1);
  const keep = best.fees.reduce((k, f) => k * (1 - Number(f) / 1e18), 1);
  return { ...best, amountOut, virtualOut, feeFrac: 1 - keep, impact: virtualOut > 0n ? Math.max(0, 1 - Number((amountOut * 1_000_000n) / virtualOut) / 1e6) : 0 };
}
/** does any Palantius pool trade these two tokens, directly or through a quote asset? */
export async function hasRoute(tin, tout) {
  const ps = await allPairs();
  const links = (a) => new Set(ps.flatMap((p) => (p.x.a === a ? [p.y.a] : p.y.a === a ? [p.x.a] : [])));
  const la = links(getAddress(tin)), b = getAddress(tout);
  if (la.has(b)) return true;
  return QUOTES.some((q) => la.has(q.a) && links(q.a).has(b));
}
/**
 * The value of `amount` of `token` in wei of ETH, for the safety cap: ETH (WETH) as itself; else LBQuoter's best route
 * to WETH at the price before slippage (virtualAmountsWithoutSlippage); when no pool can fill that, the active-bin
 * prices of the deepest Palantius pools on the way. -> { wei, how: 'eth' | 'quote' | 'spot' | 'none' } (wei null for 'none')
 */
export async function ethValue(token, amount) {
  const a = getAddress(token);
  if (amount <= 0n) return { wei: 0n, how: 'eth' };
  if (isWeth(a)) return { wei: amount, how: 'eth' };
  const q = await bestQuote(a, WETH, amount).catch(() => null);
  if (q && q.virtualOut > 0n) return { wei: q.virtualOut, how: 'quote' };
  let s = spotEth(a, amount, await allPairs());
  if (s === null) s = spotEth(a, amount, await allPairs(5_000)); // a pool opened in the last half minute
  return s !== null && s > 0n ? { wei: s, how: 'spot' } : { wei: null, how: 'none' };
}

/* ------------------------------------------------------------------ balances */
export const ethOf = (a) => pub.getBalance({ address: a });
export const tokenOf = (ca, a) => read(ca, ERC20_ABI, 'balanceOf', [a]);
export const allowance = (ca, owner, spender) => read(ca, ERC20_ABI, 'allowance', [owner, spender]);
export const sharesApproved = (pair, owner) => read(pair, PAIR_ABI, 'isApprovedForAll', [owner, ROUTER]);
/** balances of many tokens in one multicall: Map address -> bigint */
export async function tokensOf(cas, a) {
  if (!cas.length) return new Map();
  const r = await chunked(cas.map((ca) => ({ address: ca, abi: ERC20_ABI, functionName: 'balanceOf', args: [a] })), 60, 3);
  return new Map(cas.map((ca, i) => [ca, r[i]?.status === 'success' ? r[i].result : 0n]));
}
// Robinhood Chain (Arbitrum Orbit) charges the block's base fee (about 0.02 gwei) and no tip, so that is what a
// transaction costs per unit of gas.
export async function gasPrice() {
  try { const b = await pub.getBlock(); if (b.baseFeePerGas) return b.baseFeePerGas; } catch {}
  return pub.getGasPrice();
}
export const isContract = async (a) => { const c = await pub.getCode({ address: a }).catch(() => null); return !!c && c !== '0x' && !/^0xef0100/i.test(c); };

/* ------------------------------------------------------------------ errors */
const spaced = (n) => n.replace(/^[A-Za-z0-9]+__?/, '').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
const SAY = {
  LBRouter__InsufficientAmountOut: 'The price moved past your minimum, so nothing was swapped. Ask for a new quote.',
  LBRouter__AmountSlippageCaught: 'The pool price moved past your slippage, so nothing was added. Ask again.',
  LBRouter__IdSlippageCaught: 'The price moved more than 5 bins before the deposit landed, so nothing was added. Ask again.',
  LBRouter__DeadlineExceeded: 'The transaction waited too long and expired. Nothing changed.',
  LBRouter__PairNotCreated: 'There is no Palantius pool for that pair at this bin step.',
  LBRouter__FailedToSendNATIVE: 'The router could not send the ETH out. Nothing changed.',
  LBPair__ZeroShares: 'One of the bins would get nothing. Add more, or use fewer bins.',
  LBPair__ZeroAmount: 'One of the bins would get nothing. Use a larger share.',
  LBPair__ZeroAmountsOut: 'That share is too small to take anything out of a bin.',
  LBPair__OutOfLiquidity: 'The pool does not hold enough liquidity for that. Try less.',
  LBPair__MaxTotalFeeExceeded: 'The pool fee would pass 10% on that trade. Swap less.',
  LBFactory__LBPairAlreadyExists: 'That pool already exists at this bin step. Open it with /pool.',
  LBFactory__QuoteAssetNotWhitelisted: 'That quote asset is not open on Palantius.',
  LBFactory__PresetIsLockedForUsers: 'That bin step is not open for new pools.',
  LBFactory__BinStepHasNoPreset: 'That bin step is not one of Palantius\'s presets.',
  LBFactory__IdenticalAddresses: 'A pool needs two different tokens.',
  LBToken__SpenderNotApproved: 'The router needs permission to move your pool shares first.',
  LBToken__BurnExceedsBalance: 'The wallet holds fewer pool shares than that.',
  TokenHelper__TransferFailed: 'A token transfer failed. Check the balance.',
  ERC20InsufficientBalance: 'The wallet does not hold that many tokens.',
  ERC20InsufficientAllowance: 'The router needs an approval for that token first.',
};
function reason(data) {
  if (typeof data !== 'string' || !data.startsWith('0x') || data.length < 10) return null;
  try {
    const d = decodeErrorResult({ abi: ERRORS_ABI, data });
    if (d.errorName === 'Error') return /exceeds balance|insufficient/i.test(String(d.args?.[0])) ? 'The wallet does not hold that many tokens.' : `The token refused it: ${String(d.args?.[0]).slice(0, 120)}.`;
    return SAY[d.errorName] || `The pool refused it (${spaced(d.errorName)}).`;
  } catch {}
  return null;
}
/** a plain sentence for any error a read or write can throw */
export function explain(e) {
  if (!e) return 'Something went wrong.';
  if (e.plain) return e.message;
  if (e instanceof BaseError) {
    const rev = e.walk((x) => x instanceof ContractFunctionRevertedError);
    if (rev) {
      if (rev.data?.errorName && SAY[rev.data.errorName]) return SAY[rev.data.errorName];
      const r = reason(rev.raw);
      if (r) return r;
      if (rev.reason) return `The contract refused it: ${String(rev.reason).slice(0, 120)}.`;
    }
    const raw = e.walk((x) => typeof x?.data === 'string' && x.data.startsWith('0x'));
    const r = raw && reason(raw.data);
    if (r) return r;
    if (/insufficient funds|exceeds the balance|gas required exceeds/i.test(e.message)) return 'Not enough ETH in your wallet for this plus gas.';
    if (/timed? ?out|took too long|fetch failed|HTTP request failed/i.test(e.message)) return 'Robinhood Chain did not answer in time. Check your wallet before you try again.';
    return e.shortMessage || 'The transaction failed.';
  }
  return String(e.message || e).slice(0, 300);
}

/* ------------------------------------------------------------------ gas */
// Robinhood Chain is an Arbitrum Orbit chain: eth_estimateGas already counts the L1 data cost in the gas it returns,
// so every gas figure here is the node's own estimate plus a margin, never a fixed size. A call that runs after an
// approval (an exact ERC-20 approval, or the router's permission to move pool shares) reverts when estimated before
// it, so it is estimated with a state override that grants that approval for the estimate only (eth_estimateGas's
// third parameter: nothing is written on chain).
const gasPad = (est) => est + est / 4n + 10_000n;
// An approval in mapping(owner => mapping(spender => amount)) at base slot b is at keccak(spender . keccak(owner . b)).
// A token's storage layout cannot be read from outside, so the override writes the approval at every base slot tokens
// use (0 to 63, which covers WETH (52), USDG (3) and LBPair's share approvals (2), and OpenZeppelin's ERC-7201 ERC20
// storage, which the Robinhood stock tokens use); the slots that are not the token's own are never read.
const OZ_ERC20 = 0x52c63247e1f47db19d5ce0460030c497f067ca4cebf71ba98eeadabe20bace00n; // erc7201("openzeppelin.storage.ERC20")
const APPROVAL_BASES = [...Array.from({ length: 64 }, (_, i) => BigInt(i)), OZ_ERC20 + 1n];
const approvalSlot = (owner, spender, base) => keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'bytes32' }],
  [spender, keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [owner, base]))]));
/** a state override that lets `spender` move `owner`'s tokens (or shares, value 1n) on `contract`, for one estimate */
const granted = ({ contract, owner, spender, value = maxUint256 }) => ({
  address: getAddress(contract), stateDiff: APPROVAL_BASES.map((b) => ({ slot: approvalSlot(owner, spender, b), value: pad(toHex(value), { size: 32 }) })),
});

/* ------------------------------------------------------------------ writes */
const wallets = new Map();
function walletFor(key) {
  let w = wallets.get(key);
  if (!w) {
    const account = privateKeyToAccount(key);
    w = { account, client: createWalletClient({ account, chain, transport: transport(SEND_RPCS) }) };
    wallets.set(key, w);
  }
  return w;
}
export const addressOf = (key) => walletFor(key).account.address;

/**
 * The node's gas estimate for a contract call, with the margin, and its cost in wei at today's gas price ({ error }
 * when it would revert). `grants` lists approvals the call needs that a transaction sent just before it will give:
 * [{ contract, spender, value? }] (value 1n for LBPair shares); they hold for this estimate only.
 */
export async function estimate({ address, abi, functionName, args, value, from, grants = [] }) {
  try {
    const stateOverride = grants.length ? grants.map((g) => granted({ owner: from, ...g })) : undefined;
    const [gas, gp] = await Promise.all([pub.estimateContractGas({ address, abi, functionName, args, value, account: from, stateOverride }), gasPrice()]);
    return { gas: gasPad(gas), cost: gasPad(gas) * gp };
  } catch (e) { return { error: e }; }
}
/** the calls behind an exact ERC-20 approval and the router's permission for a pair's shares, for estimate() */
export const approveArgs = (token, spender, amount) => ({ address: getAddress(token), abi: ERC20_ABI, functionName: 'approve', args: [spender, amount] });
export const sharesApproveArgs = (pair) => ({ address: getAddress(pair), abi: PAIR_ABI, functionName: 'approveForAll', args: [ROUTER, true] });

async function sendCall(key, { address, abi, functionName, args, value }) {
  const { account, client } = walletFor(key);
  await pub.simulateContract({ address, abi, functionName, args, account, value });
  const est = await pub.estimateContractGas({ address, abi, functionName, args, account, value });
  const hash = await client.writeContract({ address, abi, functionName, args, gas: gasPad(est), value });
  const rc = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
  pairsCache.at = 0; // a swap, deposit, removal or new pool changes the pool list: the next read is fresh
  if (rc.status !== 'success') throw plain('The transaction was reverted on chain, so nothing changed (only gas was spent).', { hash });
  return { hash, rc };
}
/** a deadline for router calls: 20 minutes after the chain's latest block */
export async function deadline(min = 20) {
  const b = await pub.getBlock().catch(() => null);
  return Number(b?.timestamp ?? BigInt(Math.floor(Date.now() / 1000))) + min * 60;
}

/** approve `spender` for exactly `amount` of `token` when the allowance is short: -> the hash, or null */
export async function approveExact(key, token, spender, amount) {
  const have = await allowance(token, addressOf(key), spender);
  if (have >= amount) return null;
  return (await sendCall(key, { address: token, abi: ERC20_ABI, functionName: 'approve', args: [spender, amount] })).hash;
}

const received = (rc, ca, to) => rc.logs
  .filter((l) => getAddress(l.address) === getAddress(ca))
  .map((l) => { try { return decodeEventLog({ abi: ERC20_ABI, data: l.data, topics: l.topics }); } catch { return null; } })
  .filter((ev) => ev?.eventName === 'Transfer' && getAddress(ev.args.to) === getAddress(to))
  .reduce((s, ev) => s + ev.args.value, 0n);

/**
 * Swap `amountIn` along a quoted route (tokens and bin steps), refusing less than `minOut`. ETH in or out goes through
 * the router's NATIVE functions (route starts or ends with WETH). An ERC-20 input is approved for exactly amountIn
 * first. onApprove() runs before an approval, onSend(approved) before the swap. -> { hash, approveHash, got }
 */
export async function swap(key, { route, binSteps, amountIn, minOut, nativeIn, nativeOut }, onApprove = () => {}, onSend = () => {}) {
  const me = addressOf(key);
  const path = swapPath(route, binSteps);
  const dl = await deadline();
  let approveHash = null;
  if (!nativeIn) {
    if ((await allowance(route[0], me, ROUTER)) < amountIn) { await onApprove(); approveHash = await approveExact(key, route[0], ROUTER, amountIn); }
  }
  const before = nativeOut ? await ethOf(me) : 0n;
  await onSend(!!approveHash);
  const call = nativeIn
    ? { address: ROUTER, abi: ROUTER_ABI, functionName: 'swapExactNATIVEForTokens', args: [minOut, path, me, BigInt(dl)], value: amountIn }
    : { address: ROUTER, abi: ROUTER_ABI, functionName: nativeOut ? 'swapExactTokensForNATIVE' : 'swapExactTokensForTokens', args: [amountIn, minOut, path, me, BigInt(dl)] };
  const { hash, rc } = await sendCall(key, call);
  const got = nativeOut ? (await ethOf(me)) - before + rc.gasUsed * rc.effectiveGasPrice : received(rc, route.at(-1), me);
  return { hash, approveHash, got };
}

/**
 * An unsigned transaction { to, data, value } as js/dlmm/agent.js buildTransactions() writes it, signed with the bot
 * wallet: simulated first (a revert becomes a plain sentence through explain()), sent with the node's estimate plus
 * the margin, and waited for. -> { hash, rc }
 */
export async function sendTx(key, { to, data, value }) {
  const { account, client } = walletFor(key);
  const call = { account, to: getAddress(to), data, value: BigInt(value || 0) };
  await pub.call(call);
  const est = await pub.estimateGas(call);
  const hash = await client.sendTransaction({ to: call.to, data, value: call.value, gas: gasPad(est) });
  const rc = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
  pairsCache.at = 0;
  if (rc.status !== 'success') throw plain('The transaction was reverted on chain, so nothing changed (only gas was spent).', { hash });
  return { hash, rc };
}
/** the latest block's timestamp in unix seconds (deadlines are counted from the chain's clock) */
export async function chainNow() {
  const b = await pub.getBlock().catch(() => null);
  return Number(b?.timestamp ?? BigInt(Math.floor(Date.now() / 1000)));
}

/** the pair's DepositedToBins / WithdrawnFromBins totals in a receipt: { ids, x, y } */
export function binTotals(rc, pair, eventName) {
  let x = 0n, y = 0n;
  const ids = [];
  for (const l of rc.logs) {
    if (getAddress(l.address) !== getAddress(pair)) continue;
    try {
      const ev = decodeEventLog({ abi: PAIR_ABI, data: l.data, topics: l.topics });
      if (ev.eventName !== eventName) continue;
      ev.args.ids.forEach((id, i) => { ids.push(Number(id)); const a = unpackAmounts(ev.args.amounts[i]); x += a.x; y += a.y; });
    } catch {}
  }
  return { ids, x, y };
}

/**
 * Add liquidity with LBRouter: `params` is calls.js liquidityParameters(). When one side is WETH the ETH goes in as
 * the call's value through addLiquidityNATIVE (as the pool page does); every ERC-20 side with an amount is approved
 * for exactly that amount first. onApprove(token) runs before each approval, onSend(approvals) before the deposit.
 * -> { hash, approvals, ids, x, y }
 */
export async function addLiquidity(key, pair, params, onApprove = () => {}, onSend = () => {}) {
  const me = addressOf(key);
  const nativeX = isWeth(params.tokenX), nativeY = isWeth(params.tokenY);
  const approvals = [];
  for (const [t, amt, native] of [[params.tokenX, params.amountX, nativeX], [params.tokenY, params.amountY, nativeY]]) {
    if (native || amt <= 0n) continue;
    if ((await allowance(t, me, ROUTER)) < amt) { await onApprove(t); approvals.push(await approveExact(key, t, ROUTER, amt)); }
  }
  const native = nativeX || nativeY;
  const value = nativeX ? params.amountX : nativeY ? params.amountY : 0n;
  await onSend(approvals.length);
  const { hash, rc } = await sendCall(key, { address: ROUTER, abi: ROUTER_ABI, functionName: native ? 'addLiquidityNATIVE' : 'addLiquidity', args: [params], value: native ? value : undefined });
  return { hash, approvals, ...binTotals(rc, pair, 'DepositedToBins') };
}

/**
 * Remove shares from a pair with LBRouter (approveForAll first when the router may not move them yet). A pool with
 * WETH pays its ETH side out as plain ETH through removeLiquidityNATIVE. -> { hash, approveHash, x, y }
 */
export async function removeLiquidity(key, { pair, x, y, binStep, ids, amounts, minX, minY }, onApprove = () => {}, onSend = () => {}) {
  const me = addressOf(key);
  let approveHash = null;
  if (!(await sharesApproved(pair, me))) {
    await onApprove();
    approveHash = (await sendCall(key, { address: pair, abi: PAIR_ABI, functionName: 'approveForAll', args: [ROUTER, true] })).hash;
  }
  const dl = await deadline();
  await onSend(!!approveHash);
  const { hash, rc } = await sendCall(key, removeArgs({ x, y, binStep, ids, amounts, minX, minY }, me, dl));
  return { hash, approveHash, ...binTotals(rc, pair, 'WithdrawnFromBins') };
}
/** the router call that removes shares to `to` (removeLiquidityNATIVE when one side is WETH) */
export function removeArgs({ x, y, binStep, ids, amounts, minX, minY }, to, dl) {
  if (isWeth(x.a) || isWeth(y.a)) {
    const tok = isWeth(x.a) ? y : x, minTok = isWeth(x.a) ? minY : minX, minNat = isWeth(x.a) ? minX : minY;
    return { address: ROUTER, abi: ROUTER_ABI, functionName: 'removeLiquidityNATIVE', args: [tok.a, binStep, minTok, minNat, ids, amounts, to, BigInt(dl)] };
  }
  return { address: ROUTER, abi: ROUTER_ABI, functionName: 'removeLiquidity', args: [x.a, y.a, binStep, minX, minY, ids, amounts, to, BigInt(dl)] };
}

/** LBFactory.createLBPair (as the site's /create does): -> { hash, pair } */
export async function createPair(key, tokenX, tokenY, activeId, binStep) {
  const { hash } = await sendCall(key, { address: FACTORY, abi: FACTORY_ABI, functionName: 'createLBPair', args: [tokenX, tokenY, activeId, binStep] });
  const pair = await pairFor(tokenX, tokenY, binStep);
  if (!pair) throw plain('The pool was created, but its address was not found yet. Check the transaction.', { hash });
  return { hash, pair };
}
export const createArgs = (tokenX, tokenY, activeId, binStep) => ({ address: FACTORY, abi: FACTORY_ABI, functionName: 'createLBPair', args: [tokenX, tokenY, activeId, binStep] });

/** what sending ETH costs in gas (the node's estimate, with room): { gas, gasPrice, fee } */
export async function ethTransferCost(from, to) {
  // the sender's balance is overridden for the estimate, so an empty wallet still gets a real figure
  const est = pub.estimateGas({ account: from, to, value: 1n, stateOverride: [{ address: getAddress(from), balance: 10n ** 30n }] }).catch((e) => {
    if (/revert/i.test(e?.shortMessage || e?.message || '')) throw plain('That address does not accept ETH, so a transfer to it would fail. Nothing was sent.');
    throw e;
  });
  const [g, gp] = await Promise.all([est, gasPrice()]);
  const gas = gasPad(g);
  const price = gp * 2n; // a ceiling: the chain charges the base fee, the rest stays in the wallet
  return { gas, gasPrice: price, fee: gas * price };
}
/** ETH out of the bot wallet; amount null = everything but the gas for this transfer */
export async function sendEth(key, to, amount) {
  const { account, client } = walletFor(key);
  const [bal, cost] = await Promise.all([ethOf(account.address), ethTransferCost(account.address, to)]);
  const value = amount ?? (bal > cost.fee ? bal - cost.fee : 0n);
  if (value <= 0n) throw plain('Not enough ETH to send after gas.');
  if (value + cost.fee > bal) throw plain('Not enough ETH for that amount plus gas.');
  const hash = await client.sendTransaction({ to, value, gas: cost.gas, gasPrice: cost.gasPrice });
  const rc = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
  if (rc.status !== 'success') throw plain('The transfer was reverted.', { hash });
  return { hash, value };
}
export const sendToken = (key, ca, to, amount) => sendCall(key, { address: ca, abi: ERC20_ABI, functionName: 'transfer', args: [to, amount] });

export const ABIS = { ROUTER_ABI, PAIR_ABI, FACTORY_ABI, LENS_ABI, QUOTER_ABI };
export const txUrl = (h) => `${EXPLORER}/tx/${h}`;
export const addrUrl = (a) => `${EXPLORER}/address/${a}`;
