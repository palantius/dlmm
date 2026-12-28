// PnL cards for Palantius DLMM positions, from the chain only (no screenshots, nothing typed in by hand).
//
// One wallet in one pool:
//   in    every DepositedToBins whose `to` is the wallet
//   out   every burn of its shares (LBToken TransferBatch from the wallet to 0) and the WithdrawnFromBins of the same
//         transaction and pair (so a removal paid out in native ETH through the router still counts)
//   now   what its shares hold in each bin today (the lens), at today's active bin
// Each deposit and withdrawal is valued in the pool's token Y (USDG, or ETH) at the price of its own moment: the
// active bin read from the event's own bins (the one bin with both tokens, else the edge between the Y-only bins below
// and the X-only bins above). PnL = out + now - in, and PnL% = PnL / in.
// Shares moved between wallets (not minted or burned) are not followed. Fees in Liquidity Book v2.2 stay in the bins,
// so they are inside "now" and "out" already.
//
// HTTP (bot.mjs, reached through palantius.app/api/pnl/* in vercel.json):
//   GET  /pnl/positions?owner=0x..  every pool the wallet ever deposited into, with its numbers now
//   POST /pnl/card {owner, pair, art}  computes, renders the PNG (pnl-card.mjs), keeps it as share card pnl-<id>
//                                      (share.mjs: https://palantius.app/e/pnl-<id>, the PNG at .../e/pnl-<id>.png)
//   GET  /pnl/card/<id>             the card's numbers as JSON (the forum shows cards by id)
import { decodeEventLog, getAddress, pad } from 'viem';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { ABI } from '../js/dlmm/abi.js';
import { priceFromId, unpackAmounts } from '../js/dlmm/math.js';

export const ARTS = ['sun', 'gate', 'doors', 'cypress', 'pillar', 'colonnade', 'stair', 'peaks'];
export const ID_RE = /^[a-z0-9]{10}$/;
const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
const ev = (name) => ABI.LBPair.find((e) => e.type === 'event' && e.name === name);
const TOPIC = { dep: ev('DepositedToBins').topic, wd: ev('WithdrawnFromBins').topic, tb: ev('TransferBatch').topic };
const ZERO32 = pad('0x0', { size: 32 });
const hex = (n) => '0x' + BigInt(n).toString(16);
const num = (v) => Number(BigInt(v));

/** the bins of one DepositedToBins / WithdrawnFromBins log: [{ id, x, y }] (BigInt amounts), ids ascending */
export function binsOf(log, name) {
  const { args } = decodeEventLog({ abi: ABI.LBPair, data: log.data, topics: log.topics, eventName: name });
  return args.ids.map((id, i) => { const a = unpackAmounts(args.amounts[i]); return { id: Number(id), x: a.x, y: a.y }; }).sort((a, b) => a.id - b.id);
}

/** the active bin at the moment of a deposit or withdrawal, read from its own bins (null when it moved nothing) */
export function activeOf(bins) {
  const both = bins.filter((b) => b.x > 0n && b.y > 0n);
  if (both.length) return both[Math.floor(both.length / 2)].id;
  const ys = bins.filter((b) => b.y > 0n).map((b) => b.id), xs = bins.filter((b) => b.x > 0n).map((b) => b.id);
  if (ys.length && xs.length) return Math.round((Math.max(...ys) + Math.min(...xs)) / 2);
  if (xs.length) return Math.min(...xs);
  if (ys.length) return Math.max(...ys);
  return null;
}

const human = (raw, d) => Number(raw) / 10 ** d;
/** a list of { bins } events -> totals { x, y } (raw BigInt) and value in Y (a human number), each at its own price */
function tally(events, p) {
  let x = 0n, y = 0n, value = 0;
  for (const e of events) {
    const sx = e.bins.reduce((s, b) => s + b.x, 0n), sy = e.bins.reduce((s, b) => s + b.y, 0n);
    const at = activeOf(e.bins) ?? p.activeId;
    const price = priceFromId(at, p.binStep, p.x.d, p.y.d);
    x += sx; y += sy; value += human(sx, p.x.d) * price + human(sy, p.y.d);
  }
  return { x, y, value };
}

/**
 * The numbers of one position from already-read events (pure: the tests call it directly).
 * deposits / withdrawals: [{ block, bins }]; now: { x, y } raw held today; p: the pair ({ x, y, binStep, activeId }).
 */
export function pnlOf({ p, deposits, withdrawals, now }) {
  const inn = tally(deposits, p), out = tally(withdrawals, p);
  const price = priceFromId(p.activeId, p.binStep, p.x.d, p.y.d);
  const nowValue = human(now.x, p.x.d) * price + human(now.y, p.y.d);
  const pnl = out.value + nowValue - inn.value;
  return {
    in: { x: inn.x.toString(), y: inn.y.toString(), value: inn.value },
    out: { x: out.x.toString(), y: out.y.toString(), value: out.value },
    now: { x: now.x.toString(), y: now.y.toString(), value: nowValue },
    pnl, pnlPct: inn.value > 0 ? (pnl / inn.value) * 100 : 0, price,
  };
}

/**
 * createPnl({ rpc, pub, allPairs, pairAt, positionIn, startBlock, dir, render, saveCard, log })
 *   rpc(method, params)  raw JSON-RPC; pub: the viem client (receipts, blocks)
 *   render(card) -> PNG Buffer; saveCard(key, png, meta) keeps it for share.mjs
 */
export function createPnl({ rpc, pub, allPairs, pairAt, positionIn, startBlock, dir, render, saveCard, log = () => {}, now = () => Date.now() }) {
  const store = join(dir, 'pnl');
  mkdirSync(store, { recursive: true });
  const cache = new Map(); // owner:pair -> { at, value }
  const poolCache = new Map(); // owner -> { at, value: [pair] }
  let busy = 0;
  const waiters = [];
  const slot = async () => { if (busy >= 2) await new Promise((r) => waiters.push(r)); busy++; };
  const free = () => { busy--; const w = waiters.shift(); if (w) w(); };

  // one block number shared by a burst of reads (the poll of 15 pairs, the reads of one position)
  let head = { at: 0, n: 0 };
  async function latestBlock() {
    if (now() - head.at > 4000) head = { at: now(), n: num(await rpc('eth_blockNumber', [])) };
    return head.n;
  }
  async function logs(filter) {
    const latest = await latestBlock();
    const out = [];
    const SPAN = 9_000_000; // the node takes up to 10M blocks with an address filter (as beta.mjs)
    for (let from = startBlock; from <= latest; from += SPAN) {
      const to = Math.min(latest, from + SPAN - 1);
      out.push(...await rpc('eth_getLogs', [{ ...filter, fromBlock: hex(from), toBlock: hex(to) }]));
    }
    return { latest, logs: out };
  }

  /** every pool `owner` deposited into: [pair address] (Palantius pairs only) */
  async function poolsOf(owner) {
    const ps = await allPairs(60_000);
    if (!ps.length) return [];
    const mine = new Set(ps.map((p) => p.pair.toLowerCase()));
    // the node takes a wide block range only with one address (a list of addresses is held to 100,000 blocks):
    // one read per pair, all at once; a wallet's pool list is kept a minute
    const key = owner.toLowerCase(), hit = poolCache.get(key);
    if (hit && now() - hit.at < 60_000) return hit.value;
    const ls = (await Promise.all(ps.map((p) => logs({ address: p.pair, topics: [TOPIC.dep, null, pad(owner)] })))).flatMap((r) => r.logs);
    const value = [...new Set(ls.map((l) => l.address.toLowerCase()).filter((a) => mine.has(a)))].map((a) => getAddress(a));
    poolCache.set(key, { at: now(), value });
    return value;
  }

  /** one position, fresh from the chain */
  async function position(owner, pair) {
    const key = `${owner.toLowerCase()}:${pair.toLowerCase()}`;
    const hit = cache.get(key);
    if (hit && now() - hit.at < 30_000) return hit.value;
    await slot();
    try {
      const p = await pairAt(pair);
      const [dep, burn] = await Promise.all([
        logs({ address: pair, topics: [TOPIC.dep, null, pad(owner)] }),
        logs({ address: pair, topics: [TOPIC.tb, null, pad(owner), ZERO32] }),
      ]);
      const deposits = dep.logs.map((l) => ({ block: num(l.blockNumber), tx: l.transactionHash, bins: binsOf(l, 'DepositedToBins') }));
      const withdrawals = [];
      const rcs = await Promise.all([...new Set(burn.logs.map((l) => l.transactionHash))].map((tx) => pub.getTransactionReceipt({ hash: tx })));
      for (const rc of rcs) {
        const tx = rc.transactionHash;
        for (const l of rc.logs) {
          if (l.address.toLowerCase() !== pair.toLowerCase() || l.topics[0] !== TOPIC.wd) continue;
          withdrawals.push({ block: Number(rc.blockNumber), tx, bins: binsOf(l, 'WithdrawnFromBins') });
        }
      }
      const ids = deposits.flatMap((d) => d.bins.map((b) => b.id));
      let held = { x: 0n, y: 0n }, bins = [];
      if (ids.length) {
        const pos = await positionIn(owner, pair, [Math.min(...ids), Math.max(...ids)]);
        bins = pos.bins;
        held = { x: bins.reduce((s, b) => s + b.amountX, 0n), y: bins.reduce((s, b) => s + b.amountY, 0n) };
        p.activeId = pos.p.activeId;
      }
      const first = deposits.length ? Math.min(...deposits.map((d) => d.block)) : null;
      const [firstAt, blockAt] = await Promise.all([
        first ? pub.getBlock({ blockNumber: BigInt(first) }).then((b) => Number(b.timestamp)) : null,
        pub.getBlock({ blockNumber: BigInt(dep.latest) }).then((b) => Number(b.timestamp)),
      ]);
      const value = {
        owner: getAddress(owner), pair: getAddress(pair), x: p.x, y: p.y, binStep: p.binStep, activeId: p.activeId,
        deposits: deposits.length, withdrawals: withdrawals.length, open: bins.length > 0,
        lo: bins.length ? bins[0].id : null, hi: bins.length ? bins[bins.length - 1].id : null,
        inRange: bins.length ? p.activeId >= bins[0].id && p.activeId <= bins[bins.length - 1].id : false,
        firstAt, block: dep.latest, blockAt,
        ...pnlOf({ p, deposits, withdrawals, now: held }),
      };
      cache.set(key, { at: now(), value });
      return value;
    } finally { free(); }
  }

  async function positions(owner) {
    const pairs = await poolsOf(owner);
    const out = [];
    await Promise.all(pairs.map((pair) => position(owner, pair).then((v) => out.push(v), (e) => log('pnl position', pair, e.shortMessage || e.message))));
    return out.sort((a, b) => b.in.value - a.in.value);
  }

  const cardFile = (id) => join(store, `${id}.json`);
  function card(id) {
    if (!ID_RE.test(id) || !existsSync(cardFile(id))) return null;
    try { return JSON.parse(readFileSync(cardFile(id), 'utf8')); } catch { return null; }
  }
  async function makeCard({ owner, pair, art }) {
    const v = await position(owner, pair);
    if (!v.deposits || !(v.in.value > 0)) throw Object.assign(new Error('This wallet has no deposits in this pool.'), { plain: true, status: 404 });
    const id = randomBytes(8).toString('hex').replace(/[^a-z0-9]/g, '').slice(0, 10).padEnd(10, '0');
    const c = { id, art: ARTS.includes(art) ? art : ARTS[0], createdAt: new Date(now()).toISOString(), ...v };
    const png = render(c);
    const name = `${sym(v.x)} / ${sym(v.y)}`;
    const sign = c.pnl >= 0 ? '+' : '';
    saveCard(`pnl-${id}`, png, {
      title: `${sign}${c.pnlPct.toFixed(2)}% on ${name} | Palantius PnL card`,
      description: `A Palantius DLMM position on ${name}, bin step ${v.binStep}, read from Robinhood Chain at block ${v.block.toLocaleString('en-US')}. Make your own card at palantius.app/pnl.`,
      pair: v.pair, to: `https://palantius.app/pnl?c=${id}`,
    });
    writeFileSync(cardFile(id), JSON.stringify(c));
    log('pnl card', id, c.owner, name, c.pnlPct.toFixed(2));
    return c;
  }

  // a light limit per client: 8 cards a minute each, 40 in all
  const hits = new Map();
  let global = [];
  function allowed(ip) {
    const t = now(), win = 60_000;
    global = global.filter((x) => t - x < win);
    const mine = (hits.get(ip) || []).filter((x) => t - x < win);
    if (mine.length >= 8 || global.length >= 40) return false;
    mine.push(t); global.push(t); hits.set(ip, mine);
    return true;
  }

  function handle(req, res) {
    const u = new URL(req.url || '/', 'http://x');
    if (!u.pathname.startsWith('/pnl/')) return false;
    const send = (code, body, cache = 'no-store') => {
      res.writeHead(code, { 'content-type': 'application/json', 'cache-control': cache, 'x-content-type-options': 'nosniff' });
      res.end(JSON.stringify(body, (k, v) => (typeof v === 'bigint' ? v.toString() : v)));
    };
    const fail = (e) => { if (!e?.plain) log('pnl', e?.shortMessage || e?.message); send(e?.plain ? e.status || 400 : 502, { ok: false, error: e?.plain ? e.message : 'The chain could not be read just now. Try again in a minute.' }); };
    const ip = String(req.headers['x-real-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0] || req.headers['fly-client-ip'] || '').trim();
    const route = u.pathname.slice(5);
    if (req.method === 'GET' && route === 'positions') {
      const owner = u.searchParams.get('owner') || '';
      if (!ADDR_RE.test(owner)) { send(400, { ok: false, error: 'Give a wallet address (0x...).' }); return true; }
      positions(getAddress(owner)).then((list) => send(200, { ok: true, owner: getAddress(owner), positions: list }), fail);
      return true;
    }
    const m = route.match(/^card\/([a-z0-9]{10})$/);
    if (req.method === 'GET' && m) {
      const c = card(m[1]);
      if (!c) send(404, { ok: false, error: 'No such card.' }); else send(200, { ok: true, card: c, url: `https://palantius.app/e/pnl-${c.id}`, image: `https://palantius.app/e/pnl-${c.id}.png` }, 'public, max-age=3600');
      return true;
    }
    if (req.method === 'POST' && route === 'card') {
      let body = '';
      req.on('data', (c) => { body += c; if (body.length > 4096) req.destroy(); });
      req.on('end', () => {
        let j;
        try { j = JSON.parse(body); } catch { return send(400, { ok: false, error: 'Bad request.' }); }
        if (!ADDR_RE.test(j.owner || '') || !ADDR_RE.test(j.pair || '')) return send(400, { ok: false, error: 'Give a wallet and a pool.' });
        if (!allowed(ip)) return send(429, { ok: false, error: 'Too many cards at once. Try again in a minute.' });
        makeCard({ owner: getAddress(j.owner), pair: getAddress(j.pair), art: String(j.art || '') })
          .then((c) => send(200, { ok: true, card: c, url: `https://palantius.app/e/pnl-${c.id}`, image: `https://palantius.app/e/pnl-${c.id}.png` }), fail);
      });
      return true;
    }
    send(404, { ok: false, error: 'not found' });
    return true;
  }

  return { position, positions, poolsOf, makeCard, card, handle };
}

const WETH = '0x0bd7d308f8e1639fab988df18a8011f41eacad73';
export const sym = (t) => (String(t.a).toLowerCase() === WETH ? 'ETH' : t.s);
