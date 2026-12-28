// Palantius MCP server: a public, read-only Model Context Protocol endpoint at https://palantius.app/api/mcp.
//
// Transport: MCP Streamable HTTP, stateless. Every JSON-RPC message is a POST; answers come back as plain JSON
// (no SSE stream, no session id). Notifications and client responses get 202 with no body. GET answers 405 with a
// short JSON description, OPTIONS answers the CORS preflight. CORS is open to every origin.
//
// Read-only by construction: the only calls this file makes are eth_call / eth_blockNumber reads of Palantius's
// lens, quoter and pairs, the pool tokens (a wallet's balances and allowances) and Multicall3 (its ETH balance) on
// Robinhood Chain (chain 4663), plus data/verify.json from this deployment. There are no keys, no auth and no writes:
// nothing is signed or sent by this server. Two tools (plan_position, plan_rebalance) return unsigned transactions
// for the caller's own wallet or agent to sign and send, or not; get_position only reads.
//
// Tools: list_pools, get_pool, quote_swap, get_verification, palantius_info (reads), get_position (a wallet's bins in a
// pool), plan_position and plan_rebalance (Agentic DLMM: plans inside rules the user sets, js/dlmm/agent.js). Results
// are compact JSON text with numbers as strings (prices are token Y per 1 token X, in whole tokens). Pool-wide chain
// reads are memoised per warm instance for 15-20 s; a wallet's bins, balances and allowances are read fresh.
import { readFileSync } from 'node:fs';
import { postJson, looksLikeDnsFailure } from './_doh.mjs';
import { locksleyCheck } from './_locksley.mjs';
import { readContract, price128ToPrice, priceFromId, buildDistribution, previewAmounts, STRATEGIES, MAX_ID } from '../js/dlmm/index.js';
import {
  normalizeRules, ruleFor, rangeStatus, planRebalance, buildTransactions, userBinAmounts, RulesError, MAX_BINS_PER_SIDE,
  GAS_KEEP, RULE_DEFAULTS,
} from '../js/dlmm/agent.js';

export const SERVER_INFO = { name: 'palantius', title: 'Palantius', version: '1.1.0' };
export const SUPPORTED_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
export const DEFAULT_VERSION = '2025-06-18';

const SITE = 'https://palantius.app';
const ENDPOINT = `${SITE}/api/mcp`;
const EXPLORER = 'https://robinhoodchain.blockscout.com';
const CHAIN_ID = 4663;
const USDG = '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168';
const UPSTREAM = process.env.RH_RPC_URL || 'https://rpc.mainnet.chain.robinhood.com';
const TIMEOUT_MS = 9000;
const MAX_BODY = 64 * 1024;
const MAX_BATCH = 10;
const POOLS_TTL = 20_000;
const QUOTE_TTL = 15_000;
const BINS_AROUND = 10;
const WALK_BINS = 100; // bins read on the swap side to count the bins a quote crosses
const LENS_MAX_BINS = 1001; // PalantiusLens.MAX_BINS: most bins one lens call returns
const SCAN_PAGES = 16; // a wallet's bins: up to 16 pages of non-empty bins are checked
const BATCH_IDS = 400; // ids per LBPair.balanceOfBatch read

// Before launch data/deployments.json has no addresses: the tools that read contracts then say so in one sentence.
const DEFAULT_DEP = {
  wnative: '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73',
  multicall3: '0xcA11bde05977b3631167028862bE2a173976CA11',
};
function readJson(rel) {
  try { return JSON.parse(readFileSync(new URL(rel, import.meta.url), 'utf8')); } catch { return null; }
}
const DEP = { ...DEFAULT_DEP, ...((process.env.DEPLOYMENTS_FILE ? readJson(new URL(process.env.DEPLOYMENTS_FILE, import.meta.url)) : readJson('../data/deployments.json')) || {}) }; // the variable is for tests

const READ_ONLY_NOTE = 'Read-only: computed from on-chain view calls. Nothing is signed or sent by this server; the transactions returned are unsigned. No funds can move through this server, and the numbers can change with the next swap.';

// ---------------------------------------------------------------------------------------------------------------
// The node: one eth_call per request, quiet retries on 429 / 5xx, DoH when the resolver is hijacked
// ---------------------------------------------------------------------------------------------------------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// DoH only helps a https node named by a hostname; a local node (an anvil fork, 127.0.0.1) has nothing to resolve
const DOH_ABLE = UPSTREAM.startsWith('https://') && !/^https:\/\/(localhost|\d{1,3}(\.\d{1,3}){3}|\[[0-9a-f:]+\])(:\d+)?(\/|$)/i.test(UPSTREAM);
const FORCE_DOH = process.env.RH_RPC_DOH === '1' && DOH_ABLE;
let dohUntil = 0;
async function postOnce(text) {
  if (FORCE_DOH || Date.now() < dohUntil) return postJson(UPSTREAM, text, { accept: 'application/json' }, TIMEOUT_MS);
  try {
    const r = await fetch(UPSTREAM, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: text, signal: AbortSignal.timeout(TIMEOUT_MS) });
    return { status: r.status, text: await r.text() };
  } catch (e) {
    if (!DOH_ABLE || !looksLikeDnsFailure(e)) throw e;
    dohUntil = Date.now() + 10 * 60 * 1000;
    return postJson(UPSTREAM, text, { accept: 'application/json' }, TIMEOUT_MS);
  }
}
let rpcId = 1;
async function nodeRequest({ method, params }) {
  if (method !== 'eth_call' && method !== 'eth_blockNumber') throw new Error(`refused: ${method} is not a read`);
  const body = JSON.stringify({ jsonrpc: '2.0', id: rpcId++, method, params });
  const t0 = Date.now();
  let last = null;
  for (const wait of [0, 300, 900, 1800]) {
    if (wait && Date.now() - t0 + wait > 6000) break;
    if (wait) await sleep(wait);
    try {
      const r = await postOnce(body);
      if (r.status === 200) {
        const j = JSON.parse(r.text);
        if (j.error) throw Object.assign(new Error(j.error.message || 'node error'), { rpc: true });
        return j.result;
      }
      last = new Error(`the node answered HTTP ${r.status}`);
    } catch (e) {
      if (e.rpc) throw e; // a revert is an answer, not a hiccup
      last = e;
    }
  }
  throw last || new Error('the node did not answer');
}

// ---------------------------------------------------------------------------------------------------------------
// Numbers: amounts and prices leave as decimal strings
// ---------------------------------------------------------------------------------------------------------------
/** Exact decimal string of a raw integer amount with `dec` decimals. */
export function units(raw, dec) {
  let v = BigInt(raw);
  const neg = v < 0n;
  if (neg) v = -v;
  const s = v.toString().padStart(dec + 1, '0');
  const i = s.slice(0, s.length - dec) || '0';
  const f = dec ? s.slice(s.length - dec).replace(/0+$/, '') : '';
  return (neg ? '-' : '') + i + (f ? '.' + f : '');
}
/** Short decimal string: 6 decimals above 1, 6 significant digits below 1 (truncated, never rounded up). */
export function shortUnits(raw, dec) {
  const s = units(raw, dec);
  const neg = s.startsWith('-');
  let [i, f = ''] = (neg ? s.slice(1) : s).split('.');
  if (i !== '0') f = f.slice(0, 6);
  else f = f.slice(0, (f.match(/^0*/)[0].length) + 6);
  f = f.replace(/0+$/, '');
  return (neg ? '-' : '') + i + (f ? '.' + f : '');
}
/** A Number as a plain decimal string with about `sig` significant digits. */
export function num(x, sig = 8) {
  if (typeof x !== 'number' || !Number.isFinite(x)) return null;
  if (x === 0) return '0';
  const mag = Math.floor(Math.log10(Math.abs(x)));
  if (mag < -18 || mag > 30) return x.toPrecision(sig);
  const d = Math.min(30, Math.max(0, sig - 1 - mag));
  return x.toFixed(d).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
}
/** Raw decimal string (or number) in whole tokens to a raw integer amount; extra decimals are cut. */
export function parseUnits(v, dec, name = 'amount_in') {
  const s = typeof v === 'number' ? (Number.isFinite(v) ? v.toLocaleString('en-US', { useGrouping: false, maximumFractionDigits: 20 }) : '') : String(v ?? '').trim();
  if (!/^\d*(\.\d*)?$/.test(s) || s === '' || s === '.') throw new UserError(`${name} must be a positive decimal number in whole tokens, like "0.001" (got ${JSON.stringify(v)})`);
  const [i, f = ''] = s.split('.');
  return BigInt((i || '0') + f.slice(0, dec).padEnd(dec, '0'));
}
const pct = (fee1e18) => units(BigInt(fee1e18), 16) + '%'; // 1e18 = 100%
const human = (raw, dec) => Number(BigInt(raw)) / 10 ** dec;

class UserError extends Error {}

// ---------------------------------------------------------------------------------------------------------------
// Chain reads (memoised per warm instance)
// ---------------------------------------------------------------------------------------------------------------
function memo(ctx, key, ttl, fn) {
  const now = Date.now();
  const hit = ctx.cache.get(key);
  if (hit && now - hit.at < ttl) return hit.p;
  if (ctx.cache.size > 400) ctx.cache.clear();
  const p = Promise.resolve().then(fn);
  ctx.cache.set(key, { at: now, p });
  p.catch(() => { if (ctx.cache.get(key)?.p === p) ctx.cache.delete(key); });
  return p;
}
const LIVE = /^0x[0-9a-fA-F]{40}$/.test(DEP.lens || '');
const read = (ctx, address, contract, name, args = []) => {
  if (!address) return Promise.reject(new UserError(`The Palantius contracts are not live on Robinhood Chain yet. The addresses will be posted at ${SITE}/docs.`));
  return readContract(ctx.request, { address, contract, name, args });
};

function poolView(p) {
  const dx = Number(p.tokenX.decimals), dy = Number(p.tokenY.decimals);
  const price = price128ToPrice(p.activePrice128, dx, dy);
  const rx = human(p.reserveX, dx), ry = human(p.reserveY, dy);
  return {
    pair: p.pair,
    name: `${p.tokenX.symbol}/${p.tokenY.symbol}`,
    tokenX: { symbol: p.tokenX.symbol, address: p.tokenX.token, decimals: String(dx) },
    tokenY: { symbol: p.tokenY.symbol, address: p.tokenY.token, decimals: String(dy) },
    binStep: String(p.binStep),
    activeId: String(p.activeId),
    price: num(price),
    reserveX: shortUnits(p.reserveX, dx),
    reserveY: shortUnits(p.reserveY, dy),
    tvlInY: num(rx * price + ry, 6),
    feeNow: pct(p.fees.totalFee),
    _raw: p,
  };
}
const strip = ({ _raw, ...rest }) => rest;

async function allPairs(ctx) {
  return memo(ctx, 'pairs', POOLS_TTL, async () => {
    const list = [];
    for (let i = 0; i < 1000; i += 100) {
      const r = await read(ctx, DEP.lens, 'PalantiusLens', 'getPairs', [i, 100]);
      list.push(...r.pairs);
      if (list.length >= Number(r.total) || !r.pairs.length) break;
    }
    return list.map(poolView);
  });
}

const isAddr = (s) => typeof s === 'string' && /^0x[0-9a-fA-F]{40}$/.test(s.trim());
const ETH_ALIASES = new Set(['ETH', 'WETH']);
function symbolMatches(sym, want) {
  const a = String(sym || '').toUpperCase(), b = String(want || '').toUpperCase().replace(/^\$/, '');
  return a === b || (ETH_ALIASES.has(a) && ETH_ALIASES.has(b));
}

/** A pair address, or a name like "ETH/USDG" / "GME/USDG@10" matched against the factory's pairs. */
async function resolvePair(ctx, input) {
  const s = String(input ?? '').trim();
  if (!s) throw new UserError('pair is required: a pair address (0x...) or a name like "ETH/USDG" (call list_pools to see them)');
  if (isAddr(s)) return { address: s, matched: null };
  const m = /^\$?([A-Za-z0-9.]+)\s*[/\-]\s*\$?([A-Za-z0-9.]+)(?:\s*(?:@|\s)\s*(\d+))?$/.exec(s);
  if (!m) throw new UserError(`pair "${s}" is neither an address nor a name like "ETH/USDG"`);
  const [, a, b, step] = m;
  const pools = (await allPairs(ctx)).filter((p) => {
    const fwd = symbolMatches(p.tokenX.symbol, a) && symbolMatches(p.tokenY.symbol, b);
    const rev = symbolMatches(p.tokenX.symbol, b) && symbolMatches(p.tokenY.symbol, a);
    return (fwd || rev) && (!step || p.binStep === step);
  });
  if (!pools.length) throw new UserError(`no Palantius pool matches "${s}" (call list_pools to see every pool)`);
  pools.sort((x, y) => Number(y.tvlInY || 0) - Number(x.tvlInY || 0));
  const others = pools.slice(1).map((p) => `${p.name}@${p.binStep} ${p.pair}`);
  return { address: pools[0].pair, matched: `${pools[0].name} bin step ${pools[0].binStep}${others.length ? ` (largest of ${pools.length}; others: ${others.join(', ')})` : ''}` };
}

async function readPair(ctx, address) {
  try {
    return await read(ctx, DEP.lens, 'PalantiusLens', 'getPair', [address]);
  } catch (e) {
    if (/revert/i.test(e.message || '')) throw new UserError(`${address} is not a Palantius pair (call list_pools to see every pool)`);
    throw e;
  }
}
const pairInfo = (ctx, address) => memo(ctx, `pair:${address.toLowerCase()}`, QUOTE_TTL, () => readPair(ctx, address));

// ---------------------------------------------------------------------------------------------------------------
// A wallet in a pool (read fresh: these answers feed transactions)
// ---------------------------------------------------------------------------------------------------------------
const ZERO_ADDR = /^0x0{40}$/;
function ownerOf(v) {
  const s = String(v ?? '').trim();
  if (!isAddr(s) || ZERO_ADDR.test(s)) throw new UserError(`owner must be a wallet address (0x and 40 hex digits), got ${JSON.stringify(v ?? null)}`);
  return s.toLowerCase();
}
const same = (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase();
const isNativeTok = (t) => same(t.token, DEP.wnative);
const shown = (t) => (isNativeTok(t) ? 'ETH' : t.symbol);

/**
 * Every bin `owner` holds in `pair`, wherever it sits: the pool's non-empty bins come from the lens (lowest first,
 * LENS_MAX_BINS per read), the owner's share of each from LBPair.balanceOfBatch, and what a share is worth from the
 * same reserves (PalantiusLens._userBin's rounding).
 */
async function ownerBins(ctx, pair, owner) {
  const nonEmpty = [];
  for (let page = 0, from = 0; ; page++) {
    const part = await read(ctx, DEP.lens, 'PalantiusLens', 'getNonEmptyBins', [pair, from, MAX_ID, LENS_MAX_BINS]);
    nonEmpty.push(...part);
    if (part.length < LENS_MAX_BINS) break;
    from = Number(part[part.length - 1].id) + 1;
    if (from > MAX_ID) break;
    if (page + 1 >= SCAN_PAGES) throw new UserError(`this pool has more than ${SCAN_PAGES * LENS_MAX_BINS} non-empty bins, too many to scan for one wallet`);
  }
  const held = [];
  for (let i = 0; i < nonEmpty.length; i += BATCH_IDS) {
    const chunk = nonEmpty.slice(i, i + BATCH_IDS);
    const bals = await read(ctx, pair, 'LBPair', 'balanceOfBatch', [chunk.map(() => owner), chunk.map((b) => b.id)]);
    chunk.forEach((b, k) => {
      const balance = BigInt(bals[k]);
      if (balance > 0n) held.push({ id: Number(b.id), balance, totalSupply: BigInt(b.totalSupply), reserveX: BigInt(b.reserveX), reserveY: BigInt(b.reserveY), ...userBinAmounts(b, balance) });
    });
  }
  return { held, nonEmpty: nonEmpty.length };
}

/** What `owner` can spend of each token (ETH for the WETH side, less 0.001 ETH kept for gas) and the router's allowances. */
async function walletState(ctx, p, owner) {
  const one = (t) => (isNativeTok(t)
    ? read(ctx, DEP.multicall3, 'Multicall3', 'getEthBalance', [owner]).then((v) => ({ balance: BigInt(v) > GAS_KEEP ? BigInt(v) - GAS_KEEP : 0n, raw: BigInt(v), allowance: null }))
    : Promise.all([read(ctx, t.token, 'ERC20', 'balanceOf', [owner]), read(ctx, t.token, 'ERC20', 'allowance', [owner, DEP.router])]).then(([b, a]) => ({ balance: BigInt(b), raw: BigInt(b), allowance: BigInt(a) })));
  const [x, y, approvedForAll] = await Promise.all([one(p.tokenX), one(p.tokenY), read(ctx, p.pair, 'LBPair', 'isApprovedForAll', [owner, DEP.router])]);
  return { x, y, approvedForAll: !!approvedForAll };
}

const planPool = (p) => ({ pair: p.pair, tokenX: p.tokenX, tokenY: p.tokenY, binStep: Number(p.binStep), activeId: Number(p.activeId) });
function binPriceOf(p) {
  const dx = Number(p.tokenX.decimals), dy = Number(p.tokenY.decimals), step = Number(p.binStep);
  return (id) => num(priceFromId(Number(id), step, dx, dy));
}
function statusView(p, st) {
  const price = binPriceOf(p);
  const out = { activeId: String(st.activeId), activePrice: price(st.activeId), hasPosition: st.hasPosition, inRange: st.hasPosition ? st.inRange : null };
  if (!st.hasPosition) return out;
  return {
    ...out,
    range: { lo: String(st.lo), hi: String(st.hi), priceLo: price(st.lo), priceHi: price(st.hi), binsHeld: String(st.bins) },
    outside: st.inRange ? null : { side: st.side, distance: String(st.distance), meaning: st.side === 'below' ? `the active bin is ${st.distance} bin(s) below the range: every bin held is above it and holds only ${shown(p.tokenX)}` : `the active bin is ${st.distance} bin(s) above the range: every bin held is below it and holds only ${shown(p.tokenY)}` },
  };
}
function addView(p, add) {
  const price = binPriceOf(p);
  const dx = Number(p.tokenX.decimals), dy = Number(p.tokenY.decimals);
  const pv = previewAmounts(add.distribution, add.amountX, add.amountY);
  const a = Number(add.distribution.activeId);
  return {
    strategy: add.distribution.strategy,
    amountX: units(add.amountX, dx), amountY: units(add.amountY, dy), amountXRaw: BigInt(add.amountX).toString(), amountYRaw: BigInt(add.amountY).toString(),
    activeId: String(a), minId: String(Math.min(...add.distribution.ids)), maxId: String(Math.max(...add.distribution.ids)), binCount: String(add.distribution.ids.length),
    bins: pv.bins.map((b) => ({ id: String(b.id), offset: String(b.id - a), price: price(b.id), x: shortUnits(b.amountX, dx), y: shortUnits(b.amountY, dy) })),
    refund: { x: units(pv.refundX, dx), y: units(pv.refundY, dy), note: 'rounding dust the pair sends back' },
  };
}
const ruleView = (r) => r && { strategy: r.strategy, binsLeft: String(r.binsLeft), binsRight: String(r.binsRight), maxAmountX: r.maxAmountX, maxAmountY: r.maxAmountY, trigger: String(r.trigger), minIntervalSec: String(r.minIntervalSec), slippageBps: String(r.slippageBps), idSlippage: String(r.idSlippage) };
const SEND_NOTE = 'Unsigned. Sign and send them from the owner address in this order, waiting for each to succeed before the next, and stop at the first failure. The deadline is 20 minutes after this plan; plan again after that.';
const nowSec = (ctx) => Math.floor(Number(ctx.now ? ctx.now() : Date.now() / 1000));
function intArg(v, name, lo, hi) {
  const n = typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v.trim()) : v;
  if (!Number.isInteger(n) || n < lo || n > hi) throw new UserError(`${name} must be a whole number from ${lo} to ${hi} (got ${JSON.stringify(v ?? null)})`);
  return n;
}

// ---------------------------------------------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------------------------------------------
const PAIR_ARG = { type: 'string', description: 'Pair address (0x...) or a pool name such as "ETH/USDG", "GME/USDG" or "NVDA/USDG@10" (optional @binStep; ETH and WETH are the same token).' };
const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const OWNER_ARG = { type: 'string', description: 'The wallet address (0x...) that holds the liquidity, or will. Its bins are read; transactions are built for it to sign.' };
const RULE_FIELDS = {
  strategy: { type: 'string', enum: STRATEGIES.slice(), description: 'Shape: spot, curve or bidask.' },
  binsLeft: { type: 'integer', minimum: 0, maximum: MAX_BINS_PER_SIDE, description: 'Bins below the active bin.' },
  binsRight: { type: 'integer', minimum: 0, maximum: MAX_BINS_PER_SIDE, description: 'Bins above the active bin.' },
  maxAmountX: { type: 'string', description: 'Budget: the most token X ever added to this pool, raw units as a string of digits (1 ETH = "1000000000000000000").' },
  maxAmountY: { type: 'string', description: 'Budget: the most token Y ever added to this pool, raw units as a string of digits (1 USDG = "1000000").' },
  trigger: { type: 'integer', minimum: 0, maximum: 1000, description: 'Bins the active bin may sit outside the range before acting (default 0).' },
  minIntervalSec: { type: 'integer', minimum: 60, description: 'Seconds between two actions in a pool (default 3600).' },
  slippageBps: { type: 'integer', minimum: 1, maximum: 500, description: 'Minimum amounts, in basis points (default 50 = 0.5%).' },
  idSlippage: { type: 'integer', minimum: 0, maximum: 50, description: 'Bins the active bin may move before a deposit is refused (default 5).' },
};
const RULES_ARG = {
  type: 'object',
  description: 'The user\'s rules. Every pool needs strategy, binsLeft, binsRight and a budget (maxAmountX and/or maxAmountY), in the pool or in defaults.',
  properties: {
    defaults: { type: 'object', properties: RULE_FIELDS, additionalProperties: false, description: 'Fields for every pool that does not set its own.' },
    pools: { type: 'array', minItems: 1, maxItems: 20, description: 'The allowlist: the only pools a plan is made for.', items: { type: 'object', properties: { pair: { type: 'string', description: 'Pair address (0x...).' }, ...RULE_FIELDS }, required: ['pair'], additionalProperties: false } },
  },
  required: ['pools'],
};

export const TOOLS = [
  {
    name: 'list_pools',
    title: 'List Palantius pools',
    description: 'Every Palantius DLMM pool (Liquidity Book v2.2 fork) on Robinhood Chain, read live from the factory through the Palantius lens: token symbols and addresses, bin step, active bin id, price (token Y per 1 token X, in whole tokens), reserves, total value in token Y and the fee a swap pays now. Read-only.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { title: 'List Palantius pools', ...RO },
    async run(_args, ctx) {
      const pools = await allPairs(ctx);
      return {
        chainId: String(CHAIN_ID),
        count: String(pools.length),
        note: 'price = token Y per 1 token X in whole tokens; reserves in whole tokens; tvlInY = reserveX * price + reserveY, in token Y.',
        pools: pools.map(strip),
      };
    },
  },
  {
    name: 'get_pool',
    title: 'Get one Palantius pool',
    description: 'One Palantius pool in detail: active bin and price, base fee and variable fee right now, protocol share, reserves, the liquidity in the bins around the active one (10 below to 10 above, from the Palantius lens; empty bins left out) and links to the explorer and the pool page. Read-only.',
    inputSchema: { type: 'object', properties: { pair: PAIR_ARG }, required: ['pair'], additionalProperties: false },
    annotations: { title: 'Get one Palantius pool', ...RO },
    async run(args, ctx) {
      const { address, matched } = await resolvePair(ctx, args.pair);
      const p = await pairInfo(ctx, address);
      const around = await memo(ctx, `around:${address.toLowerCase()}`, QUOTE_TTL, () => read(ctx, DEP.lens, 'PalantiusLens', 'getBinsAround', [address, BINS_AROUND, BINS_AROUND]));
      const v = poolView(p);
      const dx = Number(p.tokenX.decimals), dy = Number(p.tokenY.decimals), step = Number(p.binStep);
      const binPrice = (id) => Number(v.price) * Math.pow(1 + step / 10000, id - Number(p.activeId));
      const bins = around.bins
        .filter((b) => BigInt(b.reserveX) > 0n || BigInt(b.reserveY) > 0n)
        .map((b) => ({ id: String(b.id), offset: String(b.id - Number(around.activeId)), price: num(binPrice(b.id)), x: shortUnits(b.reserveX, dx), y: shortUnits(b.reserveY, dy) }));
      const f = p.fees;
      let elsewhere;
      if (!bins.length && (BigInt(p.reserveX) > 0n || BigInt(p.reserveY) > 0n)) {
        const a = Number(p.activeId);
        const far = await read(ctx, DEP.lens, 'PalantiusLens', 'getNonEmptyBins', [address, Math.max(0, a - 20000), Math.min(16777215, a + 20000), 5]).catch(() => []);
        elsewhere = { note: `No liquidity within ${BINS_AROUND} bins of the active one; the nearest non-empty bins (lowest first, up to 5):`, bins: far.map((b) => ({ id: String(b.id), offset: String(b.id - a), price: num(binPrice(b.id)), x: shortUnits(b.reserveX, dx), y: shortUnits(b.reserveY, dy) })) };
      }
      return {
        ...(matched ? { matched } : {}),
        ...strip(v),
        priceInverse: num(1 / Number(v.price)),
        fees: {
          base: pct(f.baseFee),
          variableNow: pct(f.variableFee),
          totalNow: pct(f.totalFee),
          protocolShareOfFee: units(BigInt(f.protocolShare), 2) + '%',
          note: 'Fees are charged on the amount in. The variable fee rises with volatility (bins crossed recently) and decays back to zero.',
        },
        protocolFeesPending: { x: shortUnits(p.protocolFeeX, dx), y: shortUnits(p.protocolFeeY, dy) },
        binsAround: { range: `active ${BINS_AROUND} below to ${BINS_AROUND} above`, nonEmpty: String(bins.length), bins },
        ...(elsewhere ? { liquidityElsewhere: elsewhere } : {}),
        explorer: `${EXPLORER}/address/${p.pair}`,
        page: `${SITE}/pool/${p.pair}`,
      };
    },
  },
  {
    name: 'quote_swap',
    title: 'Quote a swap (read-only)',
    description: 'A read-only quote for selling amount_in of one token in a Palantius pool: amount out, fee, price impact, effective price and the bins the swap would cross, from the pair\'s own getSwapOut, plus the best route the Palantius quoter finds for the same two tokens across every bin step. Give token_in (symbol or address of the token you sell) or swap_for_y (true = sell token X for token Y). This is a quote only: nothing is signed or sent, and it can change with the next swap.',
    inputSchema: {
      type: 'object',
      properties: {
        pair: PAIR_ARG,
        amount_in: { type: 'string', description: 'Amount of the token you sell, in whole tokens as a decimal string, e.g. "0.001" for 0.001 ETH.' },
        token_in: { type: 'string', description: 'Symbol or address of the token you sell (one of the pair\'s two tokens; ETH means WETH). Takes precedence over swap_for_y.' },
        swap_for_y: { type: 'boolean', description: 'true = sell token X for token Y, false = sell token Y for token X. Used when token_in is not given.' },
      },
      required: ['pair', 'amount_in'],
      additionalProperties: false,
    },
    annotations: { title: 'Quote a swap (read-only)', ...RO },
    async run(args, ctx) {
      const { address, matched } = await resolvePair(ctx, args.pair);
      const p = await pairInfo(ctx, address);
      const X = p.tokenX, Y = p.tokenY;
      let swapForY;
      if (args.token_in !== undefined && args.token_in !== null && String(args.token_in).trim() !== '') {
        const t = String(args.token_in).trim();
        const isX = isAddr(t) ? t.toLowerCase() === X.token.toLowerCase() : symbolMatches(X.symbol, t);
        const isY = isAddr(t) ? t.toLowerCase() === Y.token.toLowerCase() : symbolMatches(Y.symbol, t);
        if (!isX && !isY) throw new UserError(`token_in "${t}" is not in this pool (${X.symbol}/${Y.symbol})`);
        swapForY = isX;
      } else if (typeof args.swap_for_y === 'boolean') {
        swapForY = args.swap_for_y;
      } else {
        throw new UserError('give token_in (the symbol or address you sell) or swap_for_y (true = sell token X)');
      }
      const tin = swapForY ? X : Y, tout = swapForY ? Y : X;
      const din = Number(tin.decimals), dout = Number(tout.decimals);
      const amountIn = parseUnits(args.amount_in, din);
      if (amountIn <= 0n) throw new UserError('amount_in must be greater than zero');
      if (amountIn >= 1n << 128n) throw new UserError('amount_in is too large');

      const key = `quote:${address.toLowerCase()}:${swapForY}:${amountIn}`;
      const [swap, best, side] = await memo(ctx, key, QUOTE_TTL, () => Promise.all([
        read(ctx, address, 'LBPair', 'getSwapOut', [amountIn, swapForY]),
        read(ctx, DEP.quoter, 'LBQuoter', 'findBestPathFromAmountIn', [[tin.token, tout.token], amountIn]).catch((e) => ({ error: String(e.message || e).slice(0, 160) })),
        read(ctx, DEP.lens, 'PalantiusLens', 'getBinsAround', [address, swapForY ? WALK_BINS : 0, swapForY ? 0 : WALK_BINS]).catch(() => null),
      ]));

      const left = BigInt(swap.amountInLeft), out = BigInt(swap.amountOut), fee = BigInt(swap.fee);
      const used = amountIn - left;
      // spot output: what the swapped amount (after fee) would buy at the active bin's price with no slippage
      const P = BigInt(p.activePrice128);
      const net = used - fee;
      const ideal = net <= 0n ? 0n : swapForY ? (net * P) >> 128n : (net << 128n) / P;
      const impact = ideal > 0n ? 1 - Number(out) / Number(ideal) : null;

      // bins crossed: the swap takes token out from the active bin outward, skipping empty bins
      let binsCrossed = null;
      if (side && out > 0n) {
        const bins = side.bins.slice().sort((a, b) => (swapForY ? b.id - a.id : a.id - b.id));
        let acc = 0n, n = 0;
        for (const b of bins) {
          const r = BigInt(swapForY ? b.reserveY : b.reserveX);
          if (r === 0n) continue;
          n++; acc += r;
          if (acc >= out) break;
        }
        binsCrossed = acc >= out ? String(n) : `more than ${n} (beyond ${WALK_BINS} bins from the active one)`;
      } else if (out === 0n) binsCrossed = '0';

      const priceYperX = price128ToPrice(P, Number(X.decimals), Number(Y.decimals));
      const effOutPerIn = used > 0n ? human(out, dout) / human(used, din) : null;
      const r = {
        readOnly: READ_ONLY_NOTE,
        ...(matched ? { matched } : {}),
        pair: p.pair,
        name: `${X.symbol}/${Y.symbol}`,
        binStep: String(p.binStep),
        direction: `${tin.symbol} -> ${tout.symbol}`,
        swapForY,
        amountIn: units(amountIn, din),
        amountOut: shortUnits(out, dout),
        amountOutRaw: out.toString(),
        fee: `${shortUnits(fee, din)} ${tin.symbol}`,
        feeRate: used > 0n ? num((Number(fee) / Number(used)) * 100, 4) + '%' : null,
        priceImpact: impact === null ? null : num(Math.max(0, impact) * 100, 4) + '%',
        binsCrossed,
        effectivePrice: effOutPerIn === null ? null : `${num(effOutPerIn)} ${tout.symbol} per ${tin.symbol}`,
        poolPrice: `${num(priceYperX)} ${Y.symbol} per ${X.symbol} (active bin ${p.activeId})`,
      };
      if (left > 0n) r.notFilled = `${units(left, din)} ${tin.symbol} could not be swapped: the pool ran out of ${tout.symbol} liquidity`;
      if (out === 0n) r.warning = `This pool has no ${tout.symbol} liquidity on that side: a swap would return nothing.`;

      if (best && !best.error && best.amounts && best.amounts.length >= 2) {
        const last = best.amounts.length - 1;
        const outB = BigInt(best.amounts[last]);
        const virt = BigInt(best.virtualAmountsWithoutSlippage[last] || 0);
        const bestPair = best.pairs[0] || null;
        if (outB === 0n) r.quoter = { contract: DEP.quoter, note: 'The quoter found no route that fills this whole amount (it skips pools that would run out of liquidity).' };
        else r.quoter = {
          contract: DEP.quoter,
          bestPair: bestPair && !/^0x0{40}$/.test(bestPair) ? bestPair : null,
          bestBinStep: best.binSteps[0] !== undefined ? String(best.binSteps[0]) : null,
          amountOut: shortUnits(outB, dout),
          fee: best.fees[0] !== undefined ? pct(best.fees[0]) : null,
          priceImpact: virt > 0n ? num(Math.max(0, 1 - Number(outB) / Number(virt)) * 100, 4) + '%' : null,
          samePairAsAsked: !!bestPair && bestPair.toLowerCase() === p.pair.toLowerCase(),
        };
      } else {
        r.quoter = { contract: DEP.quoter, error: best && best.error ? best.error : 'no route' };
      }
      return r;
    },
  },
  {
    name: 'get_verification',
    title: 'Formal verification status',
    description: 'Status of Palantius\'s formal verification work with Aristotle (Harmonic\'s formal verification AI), as published on palantius.app/verify: the Rust reference of the Liquidity Book math, the recorded vectors it matches bit for bit against the Solidity libraries, and the status of properties P1 to P15. Scope: it covers the math reference, not the deployed contracts.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { title: 'Formal verification status', ...RO, openWorldHint: false },
    async run() {
      let d = readJson('../data/verify.json');
      if (!d) { // the file ships with the function (vercel.json includeFiles); the public copy is the fallback
        try { d = await (await fetch(`${SITE}/data/verify.json`, { signal: AbortSignal.timeout(5000) })).json(); } catch { d = null; }
      }
      if (!d) throw new Error('verification data is not available right now');
      const props = Array.isArray(d.properties) ? d.properties : [];
      const byStatus = {};
      for (const p of props) byStatus[p.status || 'Planned'] = String(Number(byStatus[p.status || 'Planned'] || 0) + 1);
      return {
        title: d.title,
        stage: d.stage,
        updated: d.updated,
        harmonicMath: 'Aristotle integration with HarmonicMath: ongoing',
        reference: { crate: d.crate },
        vectors: { count: d.vectors != null ? String(d.vectors) : null, meaning: d.vectorsNote },
        runs: Array.isArray(d.runs) ? d.runs : [],
        statusCounts: byStatus,
        properties: props.map((p) => ({ id: p.id, area: p.area, fn: p.fn, title: p.title, status: p.status || 'Planned', statement: p.statement, evidence: p.evidence })),
        scope: 'Proofs cover the Rust reference implementation of the math, which matches the Solidity libraries on the recorded vectors. This does not prove the deployed contracts: the vectors show agreement on the inputs recorded, not on every input, and storage, tokens, hooks and the EVM are outside the proofs. A property stays Planned until a run reports on it.',
        page: `${SITE}/verify`,
      };
    },
  },
  {
    name: 'palantius_info',
    title: 'About Palantius',
    description: 'What Palantius is and where everything lives: chain id and explorer, the factory, router, quoter, lens and pair implementation addresses, docs, this MCP endpoint and the Agentic DLMM page.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { title: 'About Palantius', ...RO, openWorldHint: false },
    async run() {
      return {
        name: 'Palantius',
        what: 'A DLMM (dynamic liquidity market maker, a Liquidity Book v2.2 fork) on Robinhood Chain: liquidity sits in discrete price bins, swaps inside one bin have no slippage, and a variable fee rises with volatility.',
        chain: { name: 'Robinhood Chain', chainId: String(CHAIN_ID), explorer: EXPLORER, publicRpc: 'https://rpc.mainnet.chain.robinhood.com' },
        live: LIVE,
        contracts: !LIVE ? null : {
          LBFactory: DEP.factory,
          LBRouter: DEP.router,
          LBQuoter: DEP.quoter,
          PalantiusLens: DEP.lens,
          LBPairImplementation: DEP.pairImplementation,
          WETH: DEP.wnative,
          USDG: USDG,
        },
        links: {
          site: SITE,
          app: `${SITE}/app`,
          docs: `${SITE}/docs`,
          verification: `${SITE}/verify`,
          mcpPage: `${SITE}/mcp`,
          agentic: `${SITE}/agentic`,
        },
        mcp: {
          endpoint: ENDPOINT,
          transport: 'Streamable HTTP (stateless JSON)',
          auth: 'none',
          access: 'read-only: no keys, no writes; nothing is signed or sent by this server. plan_position and plan_rebalance return unsigned transactions for your own wallet or agent to sign.',
          agentic: { page: `${SITE}/agentic`, tools: ['get_position', 'plan_position', 'plan_rebalance'], referenceAgent: 'agent/palantius-agent.mjs' },
        },
      };
    },
  },
  {
    name: 'get_position',
    title: 'Get a wallet position in a pool',
    description: 'The bins a wallet holds in one Palantius pool, read live: each bin with what its shares are worth in token X and token Y, the totals, the range (lowest to highest bin held, with prices), the active bin, whether the active bin is inside the range and, if not, how many bins outside and on which side. Every non-empty bin of the pool is checked, so a range far from the price is found too. Read-only.',
    inputSchema: { type: 'object', properties: { pair: PAIR_ARG, owner: OWNER_ARG }, required: ['pair', 'owner'], additionalProperties: false },
    annotations: { title: 'Get a wallet position in a pool', ...RO },
    async run(args, ctx) {
      const owner = ownerOf(args.owner);
      const { address, matched } = await resolvePair(ctx, args.pair);
      const p = await readPair(ctx, address);
      const { held } = await ownerBins(ctx, p.pair, owner);
      const st = rangeStatus({ activeId: Number(p.activeId), bins: held });
      const dx = Number(p.tokenX.decimals), dy = Number(p.tokenY.decimals);
      const price = binPriceOf(p);
      const sx = held.reduce((a, b) => a + b.amountX, 0n), sy = held.reduce((a, b) => a + b.amountY, 0n);
      const px = price128ToPrice(p.activePrice128, dx, dy);
      return {
        readOnly: READ_ONLY_NOTE,
        ...(matched ? { matched } : {}),
        pair: p.pair,
        name: `${p.tokenX.symbol}/${p.tokenY.symbol}`,
        binStep: String(p.binStep),
        owner,
        ...statusView(p, st),
        totals: { x: units(sx, dx), y: units(sy, dy), xRaw: sx.toString(), yRaw: sy.toString(), valueInY: num(human(sx, dx) * px + human(sy, dy), 8) },
        bins: held.map((b) => ({ id: String(b.id), offset: String(b.id - Number(p.activeId)), price: price(b.id), x: units(b.amountX, dx), y: units(b.amountY, dy), shares: b.balance.toString(), shareOfBin: num((Number(b.balance) / Number(b.totalSupply)) * 100, 6) + '%' })),
        note: held.length ? 'x and y are what the shares would withdraw now (fees earned are inside the bins). The range is the lowest to the highest bin held.' : 'This wallet holds no liquidity in this pool.',
        page: `${SITE}/pool/${p.pair}`,
      };
    },
  },
  {
    name: 'plan_position',
    title: 'Plan a new position (unsigned transactions)',
    description: 'Plans a deposit into one Palantius pool for a wallet: the shape (spot, curve or bidask) over binsLeft bins below and binsRight bins above the active bin (at most 100 each), a preview of what each bin gets, and the unsigned transactions to send in order from that wallet: an exact ERC20 approval when the router allowance is short, then LBRouter.addLiquidity (addLiquidityNATIVE with ETH as value when one side is WETH), with 0.5% slippage, 5 bins of id slippage and a 20 minute deadline, as the Palantius app builds them. amountX and amountY are whole tokens as decimal strings. Nothing is signed or sent by this server: the wallet or agent that owns the address decides whether to sign.',
    inputSchema: {
      type: 'object',
      properties: {
        pair: PAIR_ARG,
        owner: OWNER_ARG,
        strategy: { type: 'string', enum: STRATEGIES.slice(), description: 'spot: the same in every bin; curve: most near the active bin; bidask: most at the edges of the range.' },
        binsLeft: { type: 'integer', minimum: 0, maximum: MAX_BINS_PER_SIDE, description: `Bins below the active bin (0 to ${MAX_BINS_PER_SIDE}). They take token Y.` },
        binsRight: { type: 'integer', minimum: 0, maximum: MAX_BINS_PER_SIDE, description: `Bins above the active bin (0 to ${MAX_BINS_PER_SIDE}). They take token X.` },
        amountX: { type: 'string', description: 'Token X to add, whole tokens as a decimal string, e.g. "0.05" (ETH for WETH). "0" or omitted for none.' },
        amountY: { type: 'string', description: 'Token Y to add, whole tokens as a decimal string, e.g. "100". "0" or omitted for none.' },
      },
      required: ['pair', 'owner', 'strategy', 'binsLeft', 'binsRight'],
      additionalProperties: false,
    },
    annotations: { title: 'Plan a new position (unsigned transactions)', ...RO },
    async run(args, ctx) {
      const owner = ownerOf(args.owner);
      const strategy = String(args.strategy ?? '').trim().toLowerCase().replace(/[\s_-]/g, '');
      if (!STRATEGIES.includes(strategy)) throw new UserError(`strategy must be spot, curve or bidask (got ${JSON.stringify(args.strategy ?? null)})`);
      const binsLeft = intArg(args.binsLeft, 'binsLeft', 0, MAX_BINS_PER_SIDE), binsRight = intArg(args.binsRight, 'binsRight', 0, MAX_BINS_PER_SIDE);
      const { address, matched } = await resolvePair(ctx, args.pair);
      const p = await readPair(ctx, address);
      const X = p.tokenX, Y = p.tokenY, dx = Number(X.decimals), dy = Number(Y.decimals);
      const ax = args.amountX === undefined || args.amountX === null || args.amountX === '' ? 0n : parseUnits(args.amountX, dx, 'amountX');
      const ay = args.amountY === undefined || args.amountY === null || args.amountY === '' ? 0n : parseUnits(args.amountY, dy, 'amountY');
      if (ax === 0n && ay === 0n) throw new UserError(`give amountX (${shown(X)}), amountY (${shown(Y)}) or both, in whole tokens`);
      if (ax >= 1n << 128n || ay >= 1n << 128n) throw new UserError('that amount is too large');
      let distribution;
      try { distribution = buildDistribution({ strategy, activeId: Number(p.activeId), binsLeft, binsRight, amountX: ax, amountY: ay }); }
      catch (e) { throw new UserError(`these amounts cannot fill this range: ${e.message}. Add more, or narrow the range.`); }
      const w = await walletState(ctx, p, owner);
      const add = { amountX: ax, amountY: ay, distribution };
      const now = nowSec(ctx);
      const transactions = buildTransactions({ pool: planPool(p), owner, router: DEP.router, wnative: DEP.wnative, add, slippageBps: RULE_DEFAULTS.slippageBps, idSlippage: RULE_DEFAULTS.idSlippage, allowanceX: w.x.allowance ?? 0n, allowanceY: w.y.allowance ?? 0n, now, strategy });
      const warnings = [];
      if (ax > w.x.balance) warnings.push(`the wallet can spend ${units(w.x.balance, dx)} ${shown(X)}${isNativeTok(X) ? ' (0.001 ETH kept for gas)' : ''}, less than amountX: the deposit would fail`);
      if (ay > w.y.balance) warnings.push(`the wallet can spend ${units(w.y.balance, dy)} ${shown(Y)}${isNativeTok(Y) ? ' (0.001 ETH kept for gas)' : ''}, less than amountY: the deposit would fail`);
      if (ax === 0n || ay === 0n) warnings.push(`one-sided: only ${ax === 0n ? 'the bins at and below the active bin (token Y)' : 'the bins at and above the active bin (token X)'} are filled; liquidity cannot sit on the other side without the other token`);
      return {
        readOnly: READ_ONLY_NOTE,
        ...(matched ? { matched } : {}),
        pair: p.pair,
        name: `${X.symbol}/${Y.symbol}`,
        binStep: String(p.binStep),
        owner,
        plannedAt: String(now),
        add: addView(p, add),
        balances: { x: `${units(w.x.balance, dx)} ${shown(X)}`, y: `${units(w.y.balance, dy)} ${shown(Y)}` },
        ...(warnings.length ? { warnings } : {}),
        transactions,
        sendInOrder: SEND_NOTE,
      };
    },
  },
  {
    name: 'plan_rebalance',
    title: 'Plan a rebalance inside your rules (unsigned transactions)',
    description: 'Checks one pool for one wallet against rules the user set first (which pools, how much, how wide, how often) and says what to do: hold (with the reason), place (no position yet: the budget goes in, capped by the wallet balance, in the rule shape around the active bin) or replace (the active bin is outside the range by more than the trigger and the interval has passed: remove every bin the wallet holds in the pool, then add back what comes out, capped by the budget, in the rule shape around the current active bin). Returns the decision and the unsigned transactions in order: approve, approveForAll, remove, add. rules = { "defaults": {...}, "pools": [ { "pair": "0x...", ... } ] } with strategy (spot, curve, bidask), binsLeft and binsRight (0 to 100), maxAmountX / maxAmountY (raw units as strings), trigger (bins outside the range before acting, default 0), minIntervalSec (default 3600), slippageBps (default 50), idSlippage (default 5). Nothing is signed or sent by this server.',
    inputSchema: {
      type: 'object',
      properties: {
        pair: PAIR_ARG,
        owner: OWNER_ARG,
        rules: RULES_ARG,
        lastActionAt: { type: 'integer', description: 'Unix seconds of the last place or replace in this pool, from the caller\'s own records. Omit when there was none. Used for minIntervalSec.' },
      },
      required: ['pair', 'owner', 'rules'],
      additionalProperties: false,
    },
    annotations: { title: 'Plan a rebalance inside your rules (unsigned transactions)', ...RO },
    async run(args, ctx) {
      const owner = ownerOf(args.owner);
      let rules;
      try { rules = normalizeRules(args.rules); } catch (e) { if (e instanceof RulesError) throw new UserError(e.message); throw e; }
      let last = args.lastActionAt;
      if (last === '' || last === null) last = undefined;
      if (last !== undefined) last = intArg(last, 'lastActionAt', 0, 2 ** 40);
      const { address, matched } = await resolvePair(ctx, args.pair);
      const rule = ruleFor(rules, address);
      if (!rule) {
        return {
          readOnly: READ_ONLY_NOTE, ...(matched ? { matched } : {}), pair: address.toLowerCase(), owner, decision: 'hold',
          reason: `this pool is not in rules.pools, so no plan is made for it (the allowlist: ${rules.pools.map((r) => r.pair).join(', ')})`, transactions: [],
        };
      }
      const p = await readPair(ctx, address);
      const [{ held }, w] = await Promise.all([ownerBins(ctx, p.pair, owner), walletState(ctx, p, owner)]);
      const now = nowSec(ctx);
      const pool = planPool(p);
      const plan = planRebalance({ pool, bins: held, rules, now, lastActionAt: last, balances: { x: w.x.balance, y: w.y.balance } });
      const transactions = plan.action === 'hold' ? [] : buildTransactions({
        pool, owner, router: DEP.router, wnative: DEP.wnative, remove: plan.remove, add: plan.add, slippageBps: rule.slippageBps, idSlippage: rule.idSlippage,
        allowanceX: w.x.allowance ?? 0n, allowanceY: w.y.allowance ?? 0n, approvedForAll: w.approvedForAll, now, strategy: rule.strategy,
      });
      const dx = Number(p.tokenX.decimals), dy = Number(p.tokenY.decimals);
      return {
        readOnly: READ_ONLY_NOTE,
        ...(matched ? { matched } : {}),
        pair: p.pair,
        name: `${p.tokenX.symbol}/${p.tokenY.symbol}`,
        binStep: String(p.binStep),
        owner,
        decision: plan.action,
        reason: plan.reason,
        plannedAt: String(now),
        ...(plan.nextActionAt ? { nextActionAt: String(plan.nextActionAt) } : {}),
        position: statusView(p, plan.status),
        rule: ruleView(rule),
        ...(plan.remove ? { remove: { bins: String(plan.remove.ids.length), ids: plan.remove.ids.map(String), expectedX: units(plan.remove.expectedX, dx), expectedY: units(plan.remove.expectedY, dy), expectedXRaw: plan.remove.expectedX.toString(), expectedYRaw: plan.remove.expectedY.toString() } } : {}),
        ...(plan.add ? { add: addView(p, plan.add) } : {}),
        transactions,
        ...(transactions.length ? { sendInOrder: SEND_NOTE } : {}),
      };
    },
  },
  {
    name: 'locksley_check',
    title: 'Locksley check for a Stock Token',
    description: 'Integration with OffRouter\'s Locksley tools, the data side of Locksley-27b, OffRouter\'s model for Robinhood Chain (https://huggingface.co/OffRouter/locksley-27b). Pass a token address (0x...), a ticker like TSLA or a company name: whether it is on Robinhood\'s official Stock Token list, its contract and issuer; for an official one, the reference stock\'s last close (Chainlink market-hours feed, in USD), whether minting is open, the multiplier, and recent company news (earnings, splits, dividends, trading pauses). Read-only, never a buy or sell call. The data comes from offrouter.org (free beta endpoints), not from Palantius; check a contract on the explorer before you trust it.',
    inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'A token address (0x...), a ticker like TSLA, or a company name.' } }, required: ['query'], additionalProperties: false },
    annotations: { title: 'Locksley check for a Stock Token', ...RO },
    async run(args, ctx) {
      const q = typeof args.query === 'string' ? args.query.trim().slice(0, 80) : '';
      if (!q) throw new UserError('query is required: a token address (0x...), a ticker like TSLA, or a company name.');
      let c;
      try {
        c = await locksleyCheck(q, ctx.locksleyFetch ? { fetchImpl: ctx.locksleyFetch } : {});
      } catch (e) {
        throw new UserError(`OffRouter's Locksley tools did not answer just now (${String((e && e.message) || e).slice(0, 120)}). Try again in a few seconds.`);
      }
      const s = (v) => (v == null ? null : String(v));
      return {
        query: q,
        official: c.official,
        contract: c.contract,
        ticker: c.ticker,
        name: c.name,
        issuer: c.issuer,
        quote: c.quote ? { referenceLastCloseUsd: s(c.quote.refClose), reference: c.quote.refSource, referenceUpdated: c.quote.refUpdated, mintingOpen: c.quote.mintingOpen, multiplier: s(c.quote.multiplier) } : null,
        news: c.news.map((n) => ({ type: n.type, headline: n.headline, url: n.url, daysAgo: s(n.daysAgo) })),
        palantiusPools: c.contract ? `${SITE}/app` : null,
        source: 'OffRouter Locksley tools (beta), https://offrouter.org',
      };
    },
  },
];
const TOOL_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));
const PUBLIC_TOOLS = TOOLS.map(({ run, ...t }) => t);

const INSTRUCTIONS = 'Palantius is a DLMM (Liquidity Book v2.2 fork) on Robinhood Chain (chain 4663). This server is read-only: it reads pools, quotes, wallet positions and formal verification status, holds no keys and never signs, sends or moves funds. Start with list_pools; pass a pair address or a name like "ETH/USDG" to get_pool and quote_swap. For Agentic DLMM: get_position reads a wallet\'s bins in a pool; plan_position and plan_rebalance return unsigned transactions (approve, approveForAll, remove, add) for the user\'s own wallet or agent to sign and send in order, and plan_rebalance only plans inside the rules the user passes (which pools, how much, how wide, how often). locksley_check (an integration with OffRouter\'s Locksley tools) says whether a token is an official Robinhood Stock Token, with its reference close, minting and company news. Prices are token Y per 1 token X in whole tokens; all numbers are strings.';

// ---------------------------------------------------------------------------------------------------------------
// JSON-RPC
// ---------------------------------------------------------------------------------------------------------------
const ok = (id, result) => ({ jsonrpc: '2.0', id, result });
const fail = (id, code, message, data) => ({ jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message, ...(data !== undefined ? { data } : {}) } });
const validId = (id) => typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));

export function negotiate(requested) {
  return SUPPORTED_VERSIONS.includes(requested) ? requested : DEFAULT_VERSION;
}

/** One JSON-RPC message in, one response out (null for notifications and client responses). */
export async function handleMessage(msg, ctx) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return fail(null, -32600, 'Invalid Request: expected a JSON-RPC 2.0 object');
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id');
  if (typeof msg.method !== 'string') {
    if (hasId && ('result' in msg || 'error' in msg)) return null; // a client's response to us: nothing to say
    return fail(hasId ? msg.id : null, -32600, 'Invalid Request: method missing');
  }
  if (msg.jsonrpc !== '2.0') return hasId ? fail(msg.id, -32600, 'Invalid Request: jsonrpc must be "2.0"') : null;
  if (!hasId) return null; // notifications/initialized, notifications/cancelled, ...
  const id = msg.id;
  if (!validId(id)) return fail(null, -32600, 'Invalid Request: id must be a string or a number');
  const params = msg.params && typeof msg.params === 'object' ? msg.params : {};

  switch (msg.method) {
    case 'initialize':
      return ok(id, {
        protocolVersion: negotiate(params.protocolVersion),
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      });
    case 'ping':
      return ok(id, {});
    case 'tools/list':
      return ok(id, { tools: PUBLIC_TOOLS });
    case 'tools/call': {
      const name = params.name;
      const tool = typeof name === 'string' ? TOOL_BY_NAME.get(name) : null;
      if (!tool) return fail(id, -32602, `Unknown tool: ${String(name).slice(0, 64)}. Call tools/list.`);
      const args = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments) ? params.arguments : {};
      try {
        const data = await tool.run(args, ctx);
        return ok(id, { content: [{ type: 'text', text: JSON.stringify(data) }], isError: false });
      } catch (e) {
        const user = e instanceof UserError;
        const text = user ? e.message : `Could not read Robinhood Chain right now (${String((e && e.message) || e).slice(0, 160)}). Try again in a few seconds.`;
        return ok(id, { content: [{ type: 'text', text }], isError: true });
      }
    }
    case 'resources/list':
      return ok(id, { resources: [] });
    case 'resources/templates/list':
      return ok(id, { resourceTemplates: [] });
    case 'prompts/list':
      return ok(id, { prompts: [] });
    case 'logging/setLevel':
      return ok(id, {});
    default:
      return fail(id, -32601, `Method not found: ${msg.method.slice(0, 64)}`);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------------------------------------------
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'POST, GET, OPTIONS',
  'access-control-allow-headers': 'content-type, accept, authorization, mcp-protocol-version, mcp-session-id, last-event-id',
  'access-control-expose-headers': 'mcp-protocol-version, mcp-session-id',
  'access-control-max-age': '86400',
};
const DESCRIPTION = {
  name: 'palantius',
  description: 'Read-only MCP server for Palantius, the DLMM on Robinhood Chain: pools, quotes, wallet positions, formal verification status, and plans for Agentic DLMM returned as unsigned transactions (nothing is signed or sent by this server).',
  endpoint: ENDPOINT,
  transport: 'MCP Streamable HTTP: POST JSON-RPC messages here (stateless, JSON answers, no SSE stream).',
  tools: TOOLS.map((t) => t.name),
  auth: 'none',
  readOnly: true,
  docs: `${SITE}/mcp`,
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    let b;
    try { b = req.body; } catch (e) { reject(e); return; } // Vercel's lazy JSON parser throws on bad JSON
    if (b !== undefined && b !== null) {
      if (typeof b === 'string') return resolve(b);
      if (Buffer.isBuffer(b)) return resolve(b.toString('utf8'));
      return resolve(JSON.stringify(b));
    }
    const chunks = [];
    let n = 0;
    req.on('data', (c) => {
      n += c.length;
      if (n > MAX_BODY) { reject(Object.assign(new Error('body too large'), { tooLarge: true })); req.destroy?.(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function send(res, status, payload, extra = {}) {
  res.statusCode = status;
  for (const [k, v] of Object.entries({ ...CORS, ...extra })) res.setHeader(k, v);
  if (payload === undefined) return res.end();
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  return res.end(JSON.stringify(payload));
}

/** The read-only guard, also around a `request` handed to createHandler: eth_call and eth_blockNumber only. */
const readsOnly = (request) => (m) => {
  if (!m || (m.method !== 'eth_call' && m.method !== 'eth_blockNumber')) return Promise.reject(new Error(`refused: ${m && m.method} is not a read`));
  return request(m);
};

/** `request` answers the node calls (eth_call / eth_blockNumber only); `now` (unix seconds) and `locksleyFetch`
 * are hooks for tests. */
export function createHandler({ request = nodeRequest, now, locksleyFetch } = {}) {
  const ctx = { request: readsOnly(request), cache: new Map(), now, locksleyFetch };
  return async function handler(req, res) {
    const method = String(req.method || 'GET').toUpperCase();
    if (method === 'OPTIONS') return send(res, 204, undefined);
    if (method !== 'POST') {
      return send(res, 405, { ...DESCRIPTION, error: 'This MCP endpoint takes JSON-RPC over POST. It offers no SSE stream on GET.' }, { allow: 'POST, OPTIONS' });
    }
    let text;
    try {
      text = await readBody(req);
    } catch (e) {
      if (e && e.tooLarge) return send(res, 413, fail(null, -32600, 'request body too large'));
      return send(res, 400, fail(null, -32700, 'Parse error: body is not valid JSON'));
    }
    if (text.length > MAX_BODY) return send(res, 413, fail(null, -32600, 'request body too large'));
    let parsed;
    try { parsed = JSON.parse(text); } catch { return send(res, 400, fail(null, -32700, 'Parse error: body is not valid JSON')); }

    const version = { 'mcp-protocol-version': negotiate(req.headers?.['mcp-protocol-version']) };
    if (Array.isArray(parsed)) {
      if (!parsed.length || parsed.length > MAX_BATCH) return send(res, 400, fail(null, -32600, `Invalid Request: send 1 to ${MAX_BATCH} messages per batch`));
      const out = (await Promise.all(parsed.map((m) => handleMessage(m, ctx)))).filter(Boolean);
      return out.length ? send(res, 200, out, version) : send(res, 202, undefined, version);
    }
    const out = await handleMessage(parsed, ctx);
    return out ? send(res, 200, out, version) : send(res, 202, undefined, version);
  };
}

export default createHandler();
