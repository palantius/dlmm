#!/usr/bin/env node
/*
 * tools/price-paths.mjs: writes data/price-paths.json, the Uniswap v3 pools that the Create page (js/refprice.js),
 * tools/new-pair.mjs and tools/seed-pools.mjs read a token's market price from on Robinhood Chain (js/pricepaths.js).
 *
 * For every token in js/tokens.js: its v3 pools against USDG and WETH at fee 100, 500, 3000 and 10000
 * (UniswapV3Factory.getPool), each pool's real ERC-20 balances (never liquidity(): launch positions are single-sided)
 * and its slot0 price. Pools with an absurd price (an uninitialised or one-sided pool reads as a trillion dollars),
 * with an empty side, or far off the token's other pools are dropped; the pool whose smaller side holds the most
 * dollars wins. A path runs token -> USDG -> WETH (the WETH/USDG 0.01% pool) or token -> WETH. USDG itself goes
 * through the WETH/USDG pool; WETH is 1. A token whose best pool has under THIN_USD on its smaller side is marked thin.
 *
 *   node tools/price-paths.mjs            scan the chain, write data/price-paths.json
 *   node tools/price-paths.mjs --dry      scan and print, write nothing
 *   node tools/price-paths.mjs --check    read every price once along data/price-paths.json and print it
 *   VERBOSE=1                             also print every pool considered
 *   RH_RPC_URL=http://127.0.0.1:8671      another node (default: the public RPC; over DNS-over-HTTPS when plain DNS fails)
 * Reads only. Sends nothing.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { postJson, looksLikeDnsFailure } from '../lib/doh.js';
import { readContract } from '../js/dlmm/index.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'data/price-paths.json');
const RPC = process.env.RH_RPC_URL || 'https://rpc.mainnet.chain.robinhood.com';
const FACTORY = '0x1f7d7550B1b028f7571E69A784071F0205FD2EfA'; // Uniswap v3 factory on Robinhood Chain
const ETH_USD_POOL = '0x52e65B17fB6E5BA00Ed806f37Afcd2DaA50271Ca'; // WETH (token0) / USDG (token1), fee 100
const FEES = [100, 500, 3000, 10000];
const THIN_USD = 1000;
const VERBOSE = !!process.env.VERBOSE;
const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';
const SEL = { getPool: '0x1698ee82', balanceOf: '0x70a08231', slot0: '0x3850c7bd', token0: '0x0dfe1681' };

const lower = (a) => String(a).toLowerCase();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const word = (v) => BigInt(v).toString(16).padStart(64, '0');
const ordered = (a, b) => (BigInt(a) < BigInt(b) ? [a, b] : [b, a]);

// ---------------------------------------------------------------- the node: plain fetch, DoH after a DNS-shaped failure
let viaDoh = false;
async function post(body) {
  if (!viaDoh) {
    try {
      const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(15000) });
      return r.text();
    } catch (e) {
      if (!RPC.startsWith('https://') || !looksLikeDnsFailure(e)) throw e;
      viaDoh = true;
    }
  }
  return (await postJson(RPC, body, { accept: 'application/json' }, 20000)).text;
}
async function request({ method, params }) {
  for (let i = 0; ; i++) {
    try {
      const j = JSON.parse(await post(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })));
      if (j.error) throw Object.assign(new Error(j.error.message), { rpc: true });
      return j.result;
    } catch (e) {
      if (e.rpc && !/rate|limit|busy|timeout|temporar/i.test(e.message)) throw e;
      if (i >= 4) throw e;
      await sleep(700 * (i + 1));
    }
  }
}
/** [{ target, callData }] -> returnData hex or null each, through Multicall3 in chunks */
async function multicall(calls, chunk = 150) {
  const out = [];
  for (let i = 0; i < calls.length; i += chunk) {
    const part = calls.slice(i, i + chunk).map((c) => ({ target: c.target, allowFailure: true, callData: c.callData }));
    const res = await readContract(request, { address: MULTICALL3, contract: 'Multicall3', name: 'aggregate3', args: [part] });
    out.push(...res.map((r) => (r.success && r.returnData.length >= 66 ? r.returnData : null)));
  }
  return out;
}
const sqrtOf = (hex) => (hex ? BigInt(hex.slice(0, 66)) : 0n);
const addrOf = (hex) => (hex ? '0x' + hex.slice(26, 66) : null);

// ---------------------------------------------------------------- --check
async function check() {
  const { priceTable } = await import('../js/pricepaths.js');
  const { TOKENS } = await import('../js/tokens.js');
  const paths = JSON.parse(readFileSync(OUT, 'utf8'));
  const t = await priceTable(request, paths);
  console.log(`ETH $${t.ethUsd?.toFixed(2)}  (${t.reads} pool reads, ${t.failed} unreadable)`);
  let missing = 0;
  for (const tok of TOKENS) {
    const e = t.eth[lower(tok.a)];
    if (e == null) missing++;
    const p = paths.tokens[lower(tok.a)];
    const via = p ? (p.quote ? `${p.quote} ${p.fee / 1e4}%` : 'WETH') : '';
    console.log(`${tok.s.padEnd(6)} ${e == null ? 'no price' : `${e.toPrecision(5).padStart(12)} ETH  $${(e * t.ethUsd).toPrecision(5).padStart(9)}`}  ${via}${p?.thin ? '  thin' : ''}`);
  }
  console.log(`${TOKENS.length - missing}/${TOKENS.length} priced`);
  if (missing) process.exitCode = 1;
}

// ---------------------------------------------------------------- scan and write
async function build({ dry }) {
  const { TOKENS, BY_SYM } = await import('../js/tokens.js');
  const WETH = lower(BY_SYM.WETH.a), USDG = lower(BY_SYM.USDG.a);
  const quotes = [{ s: 'USDG', a: USDG, d: BY_SYM.USDG.d }, { s: 'WETH', a: WETH, d: BY_SYM.WETH.d }];
  const dec = { [WETH]: BY_SYM.WETH.d, [USDG]: BY_SYM.USDG.d };

  // 1. ETH in dollars
  const [s0, t0] = await multicall([{ target: ETH_USD_POOL, callData: SEL.slot0 }, { target: ETH_USD_POOL, callData: SEL.token0 }]);
  if (lower(addrOf(t0)) !== WETH) throw new Error(`the ETH/USD pool's token0 is ${addrOf(t0)}, expected WETH`);
  const ethUsd = (Number(sqrtOf(s0)) / 2 ** 96) ** 2 * 10 ** (dec[WETH] - dec[USDG]);
  if (!(ethUsd > 100 && ethUsd < 100000)) throw new Error(`ETH read as $${ethUsd}, refusing to continue`);
  console.log(`ETH $${ethUsd.toFixed(2)} (WETH/USDG 0.01%)`);
  const ethHop = (() => { const [c0, c1] = ordered(WETH, USDG); return { v: 3, pool: ETH_USD_POOL, c0, c1, in: USDG }; })();

  // 2. every v3 pool of every listed token against USDG and WETH
  const listed = TOKENS.filter((t) => ![WETH, USDG].includes(lower(t.a)));
  const want = [];
  for (const t of listed) for (const q of quotes) for (const fee of FEES) want.push({ t, q, fee });
  const got = await multicall(want.map(({ t, q, fee }) => ({ target: FACTORY, callData: SEL.getPool + word(t.a) + word(q.a) + word(fee) })));
  const pools = want.map((w, i) => ({ ...w, pool: addrOf(got[i]) })).filter((p) => p.pool && !/^0x0{40}$/.test(p.pool));
  console.log(`${pools.length} pools exist for ${listed.length} tokens`);

  // 3. real balances and spot prices
  const st = await multicall(pools.flatMap((p) => [
    { target: p.t.a, callData: SEL.balanceOf + word(p.pool) },
    { target: p.q.a, callData: SEL.balanceOf + word(p.pool) },
    { target: p.pool, callData: SEL.slot0 },
  ]));
  const measured = pools.map((p, i) => {
    const [bt, bq, s] = st.slice(3 * i, 3 * i + 3);
    if (!bt || !bq || !s) return null;
    const tokIs0 = lower(p.t.a) < lower(p.q.a);
    const raw = (Number(sqrtOf(s)) / 2 ** 96) ** 2;
    const perTok = (tokIs0 ? raw : 1 / raw) * 10 ** (p.t.d - p.q.d); // whole quote per whole token
    const qUsd = p.q.a === USDG ? 1 : ethUsd;
    const usd = perTok * qUsd;
    const tokSide = (Number(BigInt(bt)) / 10 ** p.t.d) * usd, qSide = (Number(BigInt(bq)) / 10 ** p.q.d) * qUsd;
    return { ...p, tokIs0, usd, depth: Math.min(tokSide, qSide), tokSide, qSide };
  }).filter((p) => p && p.usd > 0.01 && p.usd < 1e6 && p.depth > 1);

  // 4. per token: drop pools far off the others, then the deepest smaller side wins
  const tokens = {
    [WETH]: { d: dec[WETH], path: [] },
    [USDG]: { d: dec[USDG], path: [ethHop] },
  };
  const rows = [];
  for (const t of listed) {
    let ps = measured.filter((p) => p.t === t);
    if (ps.length >= 3) {
      const mid = [...ps].sort((a, b) => a.usd - b.usd)[Math.floor(ps.length / 2)].usd;
      ps = ps.filter((p) => p.usd / mid < 1.5 && p.usd / mid > 1 / 1.5);
    }
    ps.sort((a, b) => b.depth - a.depth);
    if (VERBOSE) for (const p of measured.filter((m) => m.t === t)) rows.push(`  ${t.s.padEnd(6)} ${p.q.s} ${String(p.fee).padStart(5)} ${p.pool}  $${p.usd.toPrecision(5).padStart(9)}  token side $${Math.round(p.tokSide).toLocaleString('en-US')}  quote side $${Math.round(p.qSide).toLocaleString('en-US')}${ps.includes(p) ? '' : '  (off the others)'}`);
    const best = ps[0];
    if (!best) { rows.push(`${t.s.padEnd(6)} no usable pool`); continue; }
    const [c0, c1] = ordered(lower(t.a), best.q.a);
    const hop = { v: 3, pool: best.pool, c0, c1, in: lower(t.a) };
    dec[lower(t.a)] = t.d;
    tokens[lower(t.a)] = {
      d: t.d,
      path: best.q.a === USDG ? [hop, ethHop] : [hop],
      quote: best.q.s, fee: best.fee, depthUsd: Math.round(best.depth),
      ...(best.depth < THIN_USD ? { thin: 1 } : {}),
    };
    rows.push(`${t.s.padEnd(6)} $${best.usd.toPrecision(5).padStart(9)}  ${best.q.s} ${String(best.fee).padStart(5)}  smaller side $${Math.round(best.depth).toLocaleString('en-US').padStart(8)}  (${ps.length} usable of ${pools.filter((p) => p.t === t).length})${best.depth < THIN_USD ? '  thin' : ''}`);
  }
  console.log(rows.join('\n'));
  const out = {
    about: `Uniswap v3 pools on Robinhood Chain that price each listed token, as a path from the token to WETH (token -> USDG -> WETH, or token -> WETH), for spot market reads (js/pricepaths.js). Picked by the deepest real balances on ${new Date().toISOString().slice(0, 10)}. Regenerate with node tools/price-paths.mjs.`,
    factory: FACTORY,
    weth: WETH,
    usdg: USDG,
    ethUsdPool: ETH_USD_POOL,
    decimals: dec,
    tokens,
  };
  const n = Object.keys(tokens).length;
  if (dry) { console.log(`--dry: ${n} tokens priced, nothing written`); return; }
  writeFileSync(OUT, JSON.stringify(out) + '\n');
  console.log(`wrote ${OUT}: ${n} of ${TOKENS.length} tokens`);
}

if (process.argv.includes('--check')) await check();
else await build({ dry: process.argv.includes('--dry') });
