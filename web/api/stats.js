// Swap stats for every Palantius pool, read from the pairs' own events on Robinhood Chain (chain 4663).
//
//   GET /api/stats -> { ok, at, block, window: { fromBlock, toBlock, fromTime, toTime, seconds, sinceLaunch },
//                       pairs: { <pair>: { swaps, legs, volY, feesY, protocolFeesY, lps, createdBlock, createdTime } },
//                       totals: { swaps, legs, lps } }
//
// volY / feesY / protocolFeesY are in whole units of the pair's token Y: each Swap event is one bin crossed, so its
// X side is valued at that bin's exact price (Y per X). The page turns Y into dollars with the same prices it uses for
// liquidity. swaps counts transactions per pool (a swap that crosses three bins is one swap, three legs).
// lps counts the wallets that ever received liquidity in a pool (DepositedToBins `to`), since the factory launched.
//
// The node allows 10,000,000 blocks per eth_getLogs with one address and one topic (100,000 with several addresses),
// and at most 10,000 logs per answer, so every pool is asked on its own and a crowded range is split in half until
// it fits. Robinhood Chain makes about 9 blocks a second: 24 hours is roughly 780,000 blocks.
// Answers are cached at the edge for two minutes (stale for ten more while one refresh runs), and in this instance.
import { readFileSync } from 'node:fs';
import { postJson, looksLikeDnsFailure } from './_doh.mjs';
import { readContract, event, decodeLog, priceFromId, unpackAmounts } from '../js/dlmm/index.js';

const UPSTREAM = process.env.RH_RPC_URL || 'https://rpc.mainnet.chain.robinhood.com';
const DAY = 86400;
const MAX_SPAN = 9_900_000; // blocks per eth_getLogs with one address (the node allows 10,000,000)
const MAX_BATCH = 5; // calls per JSON-RPC batch the node tolerates
const TIMEOUT_MS = Number(process.env.STATS_RPC_TIMEOUT_MS) || 9000; // per request to the node (longer only for local fork tests)
const FRESH_MS = 60_000; // this instance re-reads at most once a minute
const SWAP = event('LBPair', 'Swap');
const DEPOSIT = event('LBPair', 'DepositedToBins');
const CREATED = event('LBFactory', 'LBPairCreated');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hex = (n) => '0x' + Number(n).toString(16);
const lower = (a) => String(a || '').toLowerCase();

function deployment() {
  const d = JSON.parse(readFileSync(process.env.DEPLOYMENTS_FILE || new URL('../data/deployments.json', import.meta.url), 'utf8'));
  if (!d.launched || !/^0x[0-9a-fA-F]{40}$/.test(d.lens || '')) throw new Error('the contracts are not live');
  return d;
}

// ---------------------------------------------------------------- the node: batches of five, quiet retries, DoH
const FORCE_DOH = process.env.RH_RPC_DOH === '1' && UPSTREAM.startsWith('https://');
let dohUntil = 0;
async function postOnce(text) {
  if (FORCE_DOH || Date.now() < dohUntil) return postJson(UPSTREAM, text, { accept: 'application/json' }, TIMEOUT_MS);
  try {
    const r = await fetch(UPSTREAM, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: text, signal: AbortSignal.timeout(TIMEOUT_MS) });
    return { status: r.status, text: await r.text() };
  } catch (e) {
    if (!looksLikeDnsFailure(e)) throw e;
    dohUntil = Date.now() + 10 * 60 * 1000;
    return postJson(UPSTREAM, text, { accept: 'application/json' }, TIMEOUT_MS);
  }
}
async function post(body) {
  let last = null;
  for (const wait of [0, 400, 1200, 2500]) {
    if (wait) await sleep(wait);
    try {
      const r = await postOnce(JSON.stringify(body));
      if (r.status === 200) return JSON.parse(r.text);
      last = new Error(`the node answered HTTP ${r.status}`);
    } catch (e) { last = e; }
  }
  throw last;
}
// one shared queue: calls made close together go out as batches of five, two batches in flight
const queue = [];
let flying = 0, nextId = 1;
function pump() {
  while (flying < 2 && queue.length) {
    const group = queue.splice(0, MAX_BATCH);
    flying++;
    post(group.map((c) => ({ jsonrpc: '2.0', id: c.id, method: c.method, params: c.params })))
      .then((answers) => {
        const byId = new Map((Array.isArray(answers) ? answers : [answers]).map((a) => [a && a.id, a]));
        for (const c of group) {
          const a = byId.get(c.id);
          if (a && a.error) c.fail(Object.assign(new Error(a.error.message || 'node error'), { code: a.error.code }));
          else if (a && 'result' in a) c.ok(a.result);
          else c.fail(new Error('the node sent no answer for a call'));
        }
      })
      .catch((e) => group.forEach((c) => c.fail(e)))
      .finally(() => { flying--; pump(); });
  }
}
const rpc = (method, params) => new Promise((ok, fail) => { queue.push({ id: nextId++, method, params, ok, fail }); queueMicrotask(pump); });
const request = ({ method, params }) => rpc(method, params);

/** Every log for one address and one topic from `from` to `to`, split until each answer fits the node's limits. */
async function logs(address, topic, from, to, depth = 0) {
  if (to < from) return [];
  if (to - from + 1 > MAX_SPAN) {
    const parts = [];
    for (let a = from; a <= to; a += MAX_SPAN) parts.push(logs(address, topic, a, Math.min(to, a + MAX_SPAN - 1), depth));
    return (await Promise.all(parts)).flat();
  }
  try {
    return await rpc('eth_getLogs', [{ address, topics: [topic], fromBlock: hex(from), toBlock: hex(to) }]);
  } catch (e) {
    const crowded = /exceed|too many|limit|narrow|range|response size/i.test(e.message || '');
    if (!crowded || to === from || depth > 16) throw e;
    const mid = Math.floor((from + to) / 2);
    const [a, b] = await Promise.all([logs(address, topic, from, mid, depth + 1), logs(address, topic, mid + 1, to, depth + 1)]);
    return a.concat(b);
  }
}
const block = async (tag) => {
  const b = await rpc('eth_getBlockByNumber', [typeof tag === 'number' ? hex(tag) : tag, false]);
  if (!b) throw new Error(`no block ${tag}`);
  return { n: Number(b.number), t: Number(b.timestamp) };
};

// ---------------------------------------------------------------- what this instance remembers between requests
// Pool creation blocks and LP wallets only grow, so they are scanned once and then from where the last scan ended.
const mem = { created: new Map(), times: new Map(), lps: new Map(), createdTo: 0, lpsTo: 0, rate: 0 };

/** The first block at or after `ts`, to within a few seconds (two secant steps over block timestamps). */
async function blockAt(ts, latest, floor) {
  let rate = mem.rate;
  if (!(rate > 0)) {
    const probe = await block(Math.max(1, latest.n - 500_000));
    rate = (latest.n - probe.n) / Math.max(1, latest.t - probe.t);
  }
  let guess = Math.max(floor, Math.round(latest.n - (latest.t - ts) * rate));
  for (let i = 0; i < 2 && guess > floor; i++) {
    const b = await block(guess);
    const next = Math.max(floor, Math.min(latest.n, Math.round(b.n + (ts - b.t) * rate)));
    if (Math.abs(next - guess) < 20) break;
    guess = next;
  }
  mem.rate = rate;
  return guess;
}

async function compute() {
  const D = deployment();
  const start = Number(D.startBlock) || 0;
  const latest = await block('latest');

  // every pair with its tokens and bin step (the lens pages by 100)
  const list = [];
  for (let i = 0; ; i += 100) {
    const r = await readContract(request, { address: D.lens, contract: 'PalantiusLens', name: 'getPairs', args: [i, 100], blockTag: hex(latest.n) });
    list.push(...r.pairs);
    if (list.length >= Number(r.total) || !r.pairs.length) break;
  }

  // the 24-hour window, never before the factory existed
  const fromBlock = Math.max(start, await blockAt(latest.t - DAY, latest, start));
  const fromTime = fromBlock === latest.n ? latest.t : (await block(fromBlock)).t;

  // creation blocks (factory LBPairCreated), new ones only
  const cFrom = Math.max(start, mem.createdTo + 1);
  for (const l of await logs(D.factory, CREATED.topic, cFrom, latest.n)) {
    const e = decodeLog(CREATED, l);
    mem.created.set(lower(e.LBPair), Number(l.blockNumber));
  }
  mem.createdTo = latest.n;
  const need = [...new Set([...mem.created.values()])].filter((n) => !mem.times.has(n));
  await Promise.all(need.map(async (n) => { try { mem.times.set(n, (await block(n)).t); } catch { /* the age then reads as a dash */ } }));

  // per pool: Swap events in the window, LP wallets since the last scan
  const lFrom = Math.max(start, mem.lpsTo + 1);
  const pairs = {}, failed = [];
  const lpAll = new Set();
  await Promise.all(list.map(async (p) => {
    const a = lower(p.pair);
    const dx = Number(p.tokenX.decimals), dy = Number(p.tokenY.decimals), step = Number(p.binStep);
    const out = { swaps: 0, legs: 0, volY: 0, feesY: 0, protocolFeesY: 0, lps: null, createdBlock: mem.created.get(a) ?? null, createdTime: null };
    out.createdTime = out.createdBlock != null ? mem.times.get(out.createdBlock) ?? null : null;
    pairs[a] = out;
    const [sw, dep] = await Promise.allSettled([logs(a, SWAP.topic, fromBlock, latest.n), logs(a, DEPOSIT.topic, lFrom, latest.n)]);
    if (sw.status === 'fulfilled') {
      const prices = new Map(), txs = new Set();
      for (const l of sw.value) {
        const e = decodeLog(SWAP, l);
        if (!prices.has(e.id)) prices.set(e.id, priceFromId(e.id, step, dx, dy));
        const price = prices.get(e.id);
        const val = (packed) => { const v = unpackAmounts(packed); return (Number(v.x) / 10 ** dx) * price + Number(v.y) / 10 ** dy; };
        out.volY += val(e.amountsIn);
        out.feesY += val(e.totalFees);
        out.protocolFeesY += val(e.protocolFees);
        out.legs++;
        txs.add(l.transactionHash);
      }
      out.swaps = txs.size;
    } else {
      out.swaps = out.legs = out.volY = out.feesY = out.protocolFeesY = null;
      failed.push(a);
    }
    if (dep.status === 'fulfilled') {
      const set = mem.lps.get(a) || new Set();
      for (const l of dep.value) set.add(lower(decodeLog(DEPOSIT, l).to));
      mem.lps.set(a, set);
    } else {
      failed.push(a);
    }
  }));
  if (!failed.length) mem.lpsTo = latest.n; // the next scan starts after this one, unless a pool was missed
  for (const [a, out] of Object.entries(pairs)) {
    const set = mem.lps.get(a);
    if (set && !failed.includes(a)) { out.lps = set.size; set.forEach((w) => lpAll.add(w)); }
  }
  const okPairs = Object.values(pairs).filter((p) => p.swaps != null);
  return {
    ok: true,
    at: new Date(latest.t * 1000).toISOString(),
    block: latest.n,
    window: { fromBlock, toBlock: latest.n, fromTime, toTime: latest.t, seconds: latest.t - fromTime, sinceLaunch: fromBlock === start },
    pairs,
    totals: {
      swaps: okPairs.reduce((s, p) => s + p.swaps, 0),
      legs: okPairs.reduce((s, p) => s + p.legs, 0),
      lps: failed.length ? null : lpAll.size,
    },
    partial: failed.length ? [...new Set(failed)] : undefined,
  };
}

let cached = null, cachedAt = 0, inflight = null;
async function stats() {
  if (cached && Date.now() - cachedAt < FRESH_MS) return cached;
  inflight ||= compute().then((r) => { cached = r; cachedAt = Date.now(); return r; }).finally(() => { inflight = null; });
  return inflight;
}

export default async function handler(req, res) {
  res.setHeader('content-type', 'application/json; charset=utf-8');
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.statusCode = 405;
    res.setHeader('allow', 'GET');
    return res.end(JSON.stringify({ ok: false, error: 'GET this endpoint' }));
  }
  try {
    const r = await stats();
    res.statusCode = 200;
    // the browser keeps it 30 s, the edge 2 min, then serves the old answer while one refresh runs
    res.setHeader('cache-control', `public, max-age=30, s-maxage=${r.partial ? 30 : 120}, stale-while-revalidate=600`);
    return res.end(JSON.stringify(r));
  } catch (e) {
    res.statusCode = 502;
    res.setHeader('cache-control', 'public, max-age=10, s-maxage=15');
    return res.end(JSON.stringify({ ok: false, error: `stats unavailable: ${String((e && e.message) || e).slice(0, 140)}` }));
  }
}
