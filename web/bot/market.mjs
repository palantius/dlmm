// The market indexer behind palantius.app/terminal and /dashboard. It follows the swaps of the Uniswap pools that price
// every listed token on Robinhood Chain (data/price-paths.json) and the new launches of Pons, keeps one-minute candles
// and the latest trades in memory (and in DATA_DIR/market.json), and answers reads:
//   GET /market/overview                    -> { ok, at, block, ready, from, ethUsd, tokens: [{ a, s, p, h1, d1, hi, lo, vol, n, spark }] }
//   GET /market/candles?t=0x..&tf=5&n=300   -> { ok, tf, candles: [[time, open, high, low, close, volumeUsd, trades]] }
//   GET /market/trades?t=0x..&n=60          -> { ok, trades: [[time, side, usd, amount, price, tx, token]] }   (no t: every token)
//   GET /market/launches                    -> { ok, launches: [{ token, name, symbol, time, pair, price, mcap, change, trades, vol, tx }] }
// It runs on its own port (MARKET_PORT, 8081) in its own process, started by bot.mjs, so nothing here can touch the bot:
// no wallet, no secret, reads only. Alone: DATA_DIR=/tmp/m RPC=<url> node bot/market.mjs
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { encodeFunctionData, decodeFunctionResult, parseAbi } from 'viem';
import { TOKENS } from '../js/tokens.js';

const P = JSON.parse(readFileSync(new URL('../data/price-paths.json', import.meta.url), 'utf8'));
const RPCS = (process.env.RPC || 'https://rpc.mainnet.chain.robinhood.com').split(',').map((s) => s.trim()).filter(Boolean);
const PORT = Number(process.env.MARKET_PORT || 8081), DIR = process.env.DATA_DIR || './data', FILE = join(DIR, 'market.json');
const DAYS = Number(process.env.MARKET_DAYS || 5), KEEP = DAYS * 1440, EVERY = Number(process.env.MARKET_SEC || 6) * 1000, GAP = Number(process.env.MARKET_GAP || 260); // ms between two calls to the node
const SWAP3 = '0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67';
const SWAP4 = '0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f';
const LAUNCH = '0x842c5bda411a0e2bd89d5c6ff6127908991b5ace838b8ffea29341800846f331'; // TokenLaunchedInstant
const POOLREG = '0x01bf263a1db1652580721573296e1a1fa70b3d4c87f61d02a69c4e1109d2d573'; // PoolRegistered
const PONS = '0x134216de473810945cd63d6c874e7a5c42e64ced', HOOK = '0xb496109611aafb4f4b3792fff19f7bc80e5d65cc', PM = '0x8366a39cc670b4001a1121b8f6a443a643e40951';
const MC = '0xcA11bde05977b3631167028862bE2a173976CA11', ZERO = '0x0000000000000000000000000000000000000000';
const WETH = P.weth.toLowerCase(), USDG = P.usdg.toLowerCase(), Q96 = 2 ** 96;
const lower = (a) => String(a || '').toLowerCase(), hex = (n) => '0x' + n.toString(16), sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString(), 'market', ...a);

/* ---------------------------------------------------------------- the node */
// one line for every call, spaced out; when the node says 429 everything waits, longer each time (the bot shares this node)
let turn = 0, free = 0, slow = 0;
async function rpc(method, params) {
  let last;
  for (let i = 0; i < 6; i++) {
    const at = Math.max(Date.now(), free); free = at + GAP; if (at > Date.now()) await sleep(at - Date.now());
    const url = RPCS[(i ? ++turn : turn) % RPCS.length];
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(20000) });
      if (r.status === 429) { slow = Math.min(5, slow + 1); free = Math.max(free, Date.now() + 1500 * slow); throw new Error('Too Many Requests'); }
      const j = await r.json();
      if (j.error) { const e = new Error(j.error.message || 'node error'); e.node = true; throw e; }
      if (slow && Math.random() < .1) slow--;
      return j.result;
    } catch (e) { last = e; if (e.node && /limit of|exceed|range|response size/i.test(e.message)) throw e; await sleep(400 * (i + 1)); }
  }
  throw last;
}
/** logs from..to, split in halves until every answer fits the node's 10,000; handed to `use` oldest first */
async function logs(filter, from, to, use) {
  if (to < from) return;
  try { use(await rpc('eth_getLogs', [{ ...filter, fromBlock: hex(from), toBlock: hex(to) }])); } catch (e) {
    if (!e.node || to - from < 50 || !/limit|exceed|range|size/i.test(e.message)) throw e;
    const mid = (from + to) >> 1; await logs(filter, from, mid, use); await logs(filter, mid + 1, to, use);
  }
}

/* ---------------------------------------------------------------- block times: anchors, straight lines between them */
let anchors = []; // [block, time], sorted
const addAnchor = (n, t) => { if (!anchors.some((a) => a[0] === n)) { anchors.push([n, t]); anchors.sort((a, b) => a[0] - b[0]); if (anchors.length > 1200) anchors = anchors.filter((_, i) => i % 2 === 0 || i > anchors.length - 100); } };
async function anchor(n) { const b = await rpc('eth_getBlockByNumber', [n == null ? 'latest' : hex(n), false]); const v = [Number(b.number), Number(b.timestamp)]; addAnchor(...v); return v; }
function timeOf(n) {
  let lo = 0, hi = anchors.length - 1;
  if (hi < 1) return anchors[0]?.[1] ?? 0;
  if (n <= anchors[0][0]) hi = 1; else if (n >= anchors[hi][0]) lo = hi - 1; else while (hi - lo > 1) { const m = (lo + hi) >> 1; if (anchors[m][0] <= n) lo = m; else hi = m; }
  const [a, ta] = anchors[lo], [b, tb] = anchors[hi]; return Math.round(ta + ((n - a) * (tb - ta)) / (b - a));
}

/* ---------------------------------------------------------------- markets: one per token, from its first pool */
const M = new Map(), byPool = new Map();
const BY = Object.fromEntries(TOKENS.map((t) => [lower(t.a), t]));
function market(a, pool, c0, quote) {
  const inv = lower(c0) !== a; // the token is currency1: the pool's price is upside down
  const m = { a, s: a === WETH ? 'ETH' : BY[a]?.s || '?', pool: lower(pool), inv, d: P.decimals[a] ?? 18, dq: P.decimals[quote] ?? 18, eth: quote === WETH, bars: new Map(), trades: [] };
  M.set(a, m); byPool.set(m.pool, m); return m;
}
const [e0] = BigInt(WETH) < BigInt(USDG) ? [WETH] : [USDG];
const ETH = market(WETH, P.ethUsdPool, e0, USDG);
for (const [a0, t] of Object.entries(P.tokens)) {
  const a = lower(a0); if (!t.path.length || a === USDG || a === WETH) continue;
  const h = t.path[0]; if (byPool.has(lower(h.pool))) continue;
  market(a, h.pool, h.c0, lower(lower(h.c0) === a ? h.c1 : h.c0));
}
/** ETH in dollars at a minute: the last candle at or before it (or the first after, at the very start) */
let ethKeys = [];
function ethAt(min) {
  if (ethKeys.length !== ETH.bars.size) ethKeys = [...ETH.bars.keys()].sort((a, b) => a - b);
  if (!ethKeys.length) return 0;
  let lo = 0, hi = ethKeys.length - 1; if (min <= ethKeys[0]) return ETH.bars.get(ethKeys[0])[0];
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (ethKeys[m] <= min) lo = m; else hi = m - 1; }
  return ETH.bars.get(ethKeys[lo])[3];
}
const word = (d, i) => d.slice(2 + i * 64, 66 + i * 64), int = (h) => BigInt.asIntN(256, BigInt('0x' + h));
/** bars: minute -> [open, high, low, close, volume in dollars, trades, first (block, log), last (block, log)] */
function bar(m, min, p, usd, key) {
  const b = m.bars.get(min);
  if (!b) { m.bars.set(min, [p, p, p, p, usd, 1, key, key]); return; }
  if (key < b[6]) { b[0] = p; b[6] = key; } if (key >= b[7]) { b[3] = p; b[7] = key; }
  if (p > b[1]) b[1] = p; if (p < b[2]) b[2] = p; b[4] += usd; b[5]++;
}
function swap(l) {
  const m = byPool.get(lower(l.address)); if (!m || l.removed) return;
  const n = Number(l.blockNumber), idx = Number(l.logIndex), t = timeOf(n), min = Math.floor(t / 60);
  const a0 = int(word(l.data, 0)), a1 = int(word(l.data, 1)), r = Number(BigInt('0x' + word(l.data, 2))) / Q96;
  const [amt, quo] = m.inv ? [a1, a0] : [a0, a1];
  const raw = r * r, u = m.eth ? ethAt(min) : 1; if (!(raw > 0) || !(u > 0)) return;
  const p = (m.inv ? 10 ** (m.d - m.dq) / raw : raw * 10 ** (m.d - m.dq)) * u; if (!Number.isFinite(p) || !(p > 0)) return;
  const q = Math.abs(Number(amt)) / 10 ** m.d, usd = (Math.abs(Number(quo)) / 10 ** m.dq) * u;
  const key = n + idx / 1e5; bar(m, min, p, usd, key);
  if (usd >= 0.01) { m.trades.push([t, amt < 0n ? 1 : -1, usd, q, p, l.transactionHash, key]); if (m.trades.length > 400) { m.trades.sort((x, y) => y[6] - x[6]); m.trades.length = 200; } }
}

/* ---------------------------------------------------------------- Pons launches */
const L = new Map(), byId = new Map(); // token -> launch, poolId -> launch
const ERC = parseAbi(['function name() view returns (string)', 'function symbol() view returns (string)', 'function totalSupply() view returns (uint256)', 'function decimals() view returns (uint8)']);
const MCABI = parseAbi(['function aggregate3((address target, bool allowFailure, bytes callData)[] calls) view returns ((bool success, bytes returnData)[])']);
async function multicall(calls) {
  const out = await rpc('eth_call', [{ to: MC, data: encodeFunctionData({ abi: MCABI, functionName: 'aggregate3', args: [calls.map((c) => ({ target: c.to, allowFailure: true, callData: encodeFunctionData({ abi: ERC, functionName: c.fn }) }))] }) }, 'latest']);
  return decodeFunctionResult({ abi: MCABI, functionName: 'aggregate3', data: out }).map((r, i) => { try { return r.success ? decodeFunctionResult({ abi: ERC, functionName: calls[i].fn, data: r.returnData }) : null; } catch { return null; } });
}
const clean = (s, n) => String(s ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, '').trim().slice(0, n);
async function launches(from, to) {
  const found = [];
  await logs({ address: [PONS, HOOK], topics: [[LAUNCH, POOLREG]] }, from, to, (ls) => {
    for (const l of ls) if (l.topics[0] === LAUNCH) {
      const token = '0x' + l.topics[1].slice(26); if (L.has(token)) continue;
      const x = { token, by: '0x' + l.topics[2].slice(26), pair: '0x' + l.topics[3].slice(26), block: Number(l.blockNumber), time: timeOf(Number(l.blockNumber)), tx: l.transactionHash, open: null, last: null, n: 0, vol: 0, id: null, key: 0 };
      L.set(token, x); found.push(x);
    }
    for (const l of ls) if (l.topics[0] === POOLREG) { const x = L.get('0x' + word(l.data, 0).slice(24)); if (x && !x.id) { x.id = l.topics[1]; byId.set(x.id, x); } }
  });
  for (let i = 0; i < found.length; i += 40) {
    const part = found.slice(i, i + 40), r = await multicall(part.flatMap((x) => ['name', 'symbol', 'totalSupply', 'decimals'].map((fn) => ({ to: x.token, fn }))));
    part.forEach((x, j) => { x.name = clean(r[4 * j], 40) || 'Unnamed'; x.symbol = clean(r[4 * j + 1], 14) || '?'; x.d = Number(r[4 * j + 3] ?? 18); x.supply = Number(r[4 * j + 2] ?? 0n) / 10 ** x.d; });
  }
  const old = [...L.values()].sort((a, b) => b.block - a.block).slice(400); for (const x of old) { L.delete(x.token); if (x.id) byId.delete(x.id); }
  return found;
}
const quoteUsd = (a, min) => { if (a === ZERO || a === WETH) return ethAt(min); if (a === USDG) return 1; const m = M.get(a); return m ? lastPrice(m) : 0; };
function swap4(l) {
  const x = byId.get(l.topics[1]); if (!x) return;
  const n = Number(l.blockNumber), key = n + Number(l.logIndex) / 1e5, min = Math.floor(timeOf(n) / 60), qd = x.pair === ZERO ? 18 : P.decimals[x.pair] ?? 18, u = quoteUsd(x.pair, min);
  const zero = BigInt(x.token) < BigInt(x.pair), r = Number(BigInt('0x' + word(l.data, 2))) / Q96, raw = r * r; if (!(raw > 0)) return;
  const p = (zero ? raw * 10 ** (x.d - qd) : 10 ** (x.d - qd) / raw) * u, quo = Math.abs(Number(int(word(l.data, zero ? 1 : 0)))) / 10 ** qd;
  if (!Number.isFinite(p) || !(p > 0)) return;
  if (x.open == null || key < x.first) { x.open = p; x.first = key; } if (key >= x.key) { x.last = p; x.key = key; } x.n++; x.vol += quo * u;
}
async function launchSwaps(ids, from, to) { for (let i = 0; i < ids.length; i += 200) for (let a = from; a <= to; a += 780000) await logs({ address: PM, topics: [SWAP4, ids.slice(i, i + 200)] }, a, Math.min(to, a + 779999), (ls) => ls.forEach(swap4)); }

/* ---------------------------------------------------------------- following the chain */
let head = 0, tail = 0, ready = false, okAt = 0; // blocks tail..head are in the candles
const POOLS = [...byPool.keys()], OTHERS = POOLS.filter((p) => p !== ETH.pool);
function save() {
  try {
    mkdirSync(DIR, { recursive: true });
    writeFileSync(FILE + '.tmp', JSON.stringify({ v: 1, head, tail, anchors, m: [...M.values()].map((m) => [m.a, m.pool, [...m.bars], m.trades]), l: [...L.values()] })); renameSync(FILE + '.tmp', FILE);
  } catch (e) { log('save', e.message); }
}
function load() {
  try {
    const d = JSON.parse(readFileSync(FILE, 'utf8')); if (d.v !== 1) return;
    for (const [a, pool, bars, trades] of d.m) { const m = M.get(a); if (!m || m.pool !== pool) return reset(); m.bars = new Map(bars); m.trades = trades; }
    if (d.m.length !== M.size) return reset();
    head = d.head; tail = d.tail; anchors = d.anchors; for (const x of d.l) { L.set(x.token, x); if (x.id) byId.set(x.id, x); }
    log('loaded', head - tail, 'blocks');
  } catch { /* first run */ }
}
function reset() { head = tail = 0; anchors = []; for (const m of M.values()) { m.bars = new Map(); m.trades = []; } L.clear(); byId.clear(); }
function prune() { const cut = Math.floor(Date.now() / 60000) - KEEP - 60; for (const m of M.values()) for (const k of m.bars.keys()) if (k < cut) m.bars.delete(k); ethKeys = []; }
/** all swaps of one range: ETH first (it prices the pools quoted in ETH), then the others, a few at a time */
async function range(from, to) {
  if (to - from < 90000) { await logs({ address: POOLS, topics: [SWAP3] }, from, to, (ls) => { const e = (l) => lower(l.address) === ETH.pool; ls.filter(e).forEach(swap); ethKeys = []; ls.filter((l) => !e(l)).forEach(swap); }); return; }
  await logs({ address: ETH.pool, topics: [SWAP3] }, from, to, (ls) => ls.forEach(swap)); ethKeys = [];
  const q = [...OTHERS]; await Promise.all([0, 1].map(async () => { while (q.length) await logs({ address: q.shift(), topics: [SWAP3] }, from, to, (ls) => ls.forEach(swap)); }));
}
async function follow() {
  for (;;) {
    try {
      const [n] = await anchor(null);
      if (n > head) {
        const from = head + 1;
        for (let a = from; a <= n; a += 80000) { const b = Math.min(n, a + 79999); if (b < n) await anchor(b); await range(a, b); const known = [...byId.keys()]; const fresh = await launches(a, b); await launchSwaps([...new Set([...known.slice(-200), ...fresh.map((x) => x.id).filter(Boolean)])], a, b); head = b; }
      }
      okAt = Date.now();
    } catch (e) { log('follow', e.message.slice(0, 160)); }
    await sleep(EVERY);
  }
}
async function backfill() {
  // the last day first, then older days, six hours at a time, always gently
  const [n, t] = await anchor(null), [n1, t1] = await anchor(n - 400000), rate = (n - n1) / (t - t1), step = Math.round(rate * 21600);
  if (!head || n - head > step * 8) { reset(); await anchor(null); head = n; tail = n + 1; }
  const oldest = n - Math.round(rate * 86400 * DAYS);
  follow();
  let first = !ready && tail > n - step * 4;
  while (tail > oldest) {
    const to = tail - 1, from = Math.max(oldest, to - step + 1), t0 = Date.now();
    try {
      for (let i = 0; i <= 6; i++) await anchor(Math.max(1, Math.round(from + ((to - from) * i) / 6)));
      await range(from, to);
      if (tail > n - step * 4) { const f = await launches(from, to); await launchSwaps([...byId.keys()].slice(0, 400), from, to); log('launches', f.length); }
      tail = from; log('backfilled', ((n - tail) / rate / 3600).toFixed(1) + 'h', Date.now() - t0 + 'ms'); cache.clear();
      if (first && tail <= n - step * 4) { ready = true; first = false; save(); }
    } catch (e) { log('backfill', e.message.slice(0, 160)); await sleep(5000); }
    await sleep(ready ? 1500 : 100);
  }
  ready = true; save();
}

/* ---------------------------------------------------------------- answers */
const lastBar = (m, min = Infinity) => { let k = -1; for (const x of m.bars.keys()) if (x > k && x <= min) k = x; return k < 0 ? null : m.bars.get(k); };
function lastPrice(m) { return lastBar(m)?.[3] ?? 0; }
const sig = (v, d = 7) => (Number.isFinite(v) ? Number(v.toPrecision(d)) : null);
const cache = new Map();
const cached = (k, ms, f) => { const c = cache.get(k); if (c && Date.now() - c.at < ms) return c.v; const v = JSON.stringify(f()); if (cache.size > 400) cache.clear(); cache.set(k, { at: Date.now(), v }); return v; };
const head0 = () => ({ ok: true, at: okAt, block: head, ready, from: tail && anchors.length > 1 ? timeOf(tail) : null });
function overview() {
  const now = Math.floor(Date.now() / 60000), out = [];
  for (const m of M.values()) {
    const ks = [...m.bars.keys()].sort((a, b) => a - b), at = (min) => { let v = null; for (const k of ks) { if (k > min) break; v = m.bars.get(k)[3]; } return v; };
    if (!ks.length) { out.push({ a: m.a, s: m.s, p: null }); continue; }
    const p = m.bars.get(ks.at(-1))[3], b24 = at(now - 1440) ?? m.bars.get(ks[0])[0], b1 = at(now - 60) ?? b24; let vol = 0, n = 0, hi = p, lo = p;
    for (const k of ks) if (k > now - 1440) { const b = m.bars.get(k); vol += b[4]; n += b[5]; if (b[1] > hi) hi = b[1]; if (b[2] < lo) lo = b[2]; }
    const spark = []; for (let i = 0; i <= 32; i++) spark.push(sig(at(now - 1440 + i * 45) ?? b24, 5));
    out.push({ a: m.a, s: m.s, p: sig(p), h1: sig((p / b1 - 1) * 100, 4), d1: sig((p / b24 - 1) * 100, 4), hi: sig(hi), lo: sig(lo), vol: Math.round(vol * 100) / 100, n, spark });
  }
  return { ...head0(), ethUsd: sig(lastPrice(ETH)), launches24: [...L.values()].filter((x) => x.time > now * 60 - 86400).length, tokens: out };
}
function candles(m, tf, n) {
  const g = new Map(); for (const k of [...m.bars.keys()].sort((a, b) => a - b)) { const b = m.bars.get(k), t = Math.floor(k / tf) * tf, c = g.get(t); if (!c) g.set(t, [t * 60, ...b.slice(0, 6)]); else { c[2] = Math.max(c[2], b[1]); c[3] = Math.min(c[3], b[2]); c[4] = b[3]; c[5] += b[4]; c[6] += b[5]; } }
  const list = [], ks = [...g.keys()], now = Math.floor(Date.now() / 60000 / tf) * tf; if (!ks.length) return [];
  let prev = null; for (let t = Math.max(ks[0], now - n * tf); t <= now; t += tf) { const c = g.get(t); if (c) { if (prev != null) { c[1] = prev; c[2] = Math.max(c[2], prev); c[3] = Math.min(c[3], prev); } prev = c[4]; list.push(c.map((v, i) => (i === 0 || i === 6 ? v : i === 5 ? Math.round(v * 100) / 100 : sig(v)))); } else if (prev != null) list.push([t * 60, sig(prev), sig(prev), sig(prev), sig(prev), 0, 0]); }
  return list.slice(-n);
}
const row = (m) => (x) => [x[0], x[1], Math.round(x[2] * 100) / 100, sig(x[3], 5), sig(x[4]), x[5], m.a];
function trades(m, n) { const src = m ? m.trades.map((x) => [x[6], row(m)(x)]) : [...M.values()].flatMap((k) => k.trades.slice(-60).concat(k.trades.slice(0, 60)).map((x) => [x[6], row(k)(x)])); const seen = new Set(); return src.sort((a, b) => b[0] - a[0]).filter((x) => { const k = x[0] + x[1][6]; if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, n).map((x) => x[1]); }
const launchList = () => [...L.values()].sort((a, b) => b.block - a.block).slice(0, 60).map((x) => ({ token: x.token, name: x.name, symbol: x.symbol, time: x.time, pair: x.pair === ZERO ? 'ETH' : BY[x.pair]?.s || 'other', price: sig(x.last), mcap: x.last && x.supply ? Math.round(x.last * x.supply) : null, change: x.open && x.last ? sig((x.last / x.open - 1) * 100, 4) : null, trades: x.n, vol: Math.round(x.vol), tx: x.tx }));

createServer((req, res) => {
  const u = new URL(req.url || '/', 'http://x'), t = lower(u.searchParams.get('t')), m = M.get(t), num = (k, d, lo, hi) => Math.min(hi, Math.max(lo, Number(u.searchParams.get(k)) || d));
  const send = (code, body, s = 5) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': `public, max-age=${Math.min(3, s)}, s-maxage=${s}, stale-while-revalidate=30` }); res.end(body); };
  if (req.method !== 'GET') return send(405, '{"ok":false,"error":"GET only"}');
  try {
    if (u.pathname === '/market/overview') return send(200, cached('o', 4000, overview));
    if (u.pathname === '/market/launches') return send(200, cached('l', 5000, () => ({ ...head0(), launches: launchList() })), 8);
    if (u.pathname === '/market/trades') { if (t && !m) return send(404, '{"ok":false,"error":"no such market"}'); const n = num('n', 60, 1, 120); return send(200, cached(`t${t}${n}`, 3000, () => ({ ...head0(), trades: trades(m, n) })), 3); }
    if (u.pathname === '/market/candles') { if (!m) return send(404, '{"ok":false,"error":"no such market"}'); const tf = [1, 5, 15, 60, 240].includes(Number(u.searchParams.get('tf'))) ? Number(u.searchParams.get('tf')) : 5, n = num('n', 300, 10, 600); return send(200, cached(`c${t}${tf}/${n}`, 3000, () => ({ ...head0(), tf, candles: candles(m, tf, n) })), 3); }
    send(404, '{"ok":false,"error":"not found"}');
  } catch (e) { log('answer', e.message); send(500, '{"ok":false,"error":"try again"}', 1); }
}).listen(PORT, () => log('on', PORT, M.size, 'markets', RPCS.map((x) => new URL(x).host).join(',')));
load(); setInterval(() => { if (ready) { prune(); save(); } }, 300000);
(async () => { for (;;) { try { await backfill(); break; } catch (e) { log('start', e.message); await sleep(5000); } } })();
