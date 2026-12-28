// Agentic DLMM end to end on a local anvil fork of Robinhood Chain, against the live Palantius contracts
// (data/deployments.json). tools/agent-fork.sh runs it; by hand, with anvil forking Robinhood Chain on port 8745:
//   DLMM_FORK_RPC=http://127.0.0.1:8745 node --test js/dlmm/test/agent-fork.test.mjs
// Skipped without DLMM_FORK_RPC. api/mcp.js is pointed at the fork (RH_RPC_URL, read before it is imported) and called
// the way an MCP client calls it; every transaction it plans is sent to the fork only, from fresh addresses anvil
// impersonates (anvil_impersonateAccount): no key is used and nothing reaches Robinhood Chain.
//
// 1. plan_position: a Curve position on the live WETH/USDG pool (bin step 10); its approve and addLiquidityNATIVE land
// 2. a trader adds depth below the range and sells ETH until the active bin is out of the range (below it)
// 3. plan_rebalance says replace; its approveForAll, removeLiquidityNATIVE and addLiquidityNATIVE land; the old bins
//    are empty, the new range holds the new active bin, and the next plan_rebalance holds (in range)
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { encodeCall, readContract, liquidityParameters, swapPath, fn } from '../calls.js';
import { buildDistribution } from '../strategy.js';

const RPC = process.env.DLMM_FORK_RPC;
const DEP = JSON.parse(readFileSync(new URL('../../../data/deployments.json', import.meta.url), 'utf8'));
// fresh random addresses for each run (no code, no history), impersonated on the fork only
const fresh = () => '0x' + randomBytes(20).toString('hex');
const USER = fresh();
const TRADER = fresh();
const WETH = '0x0bd7d308f8e1639fab988df18a8011f41eacad73';
const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168';
const POOL_WETH_USDG_V3 = '0x52e65b17fb6e5ba00ed806f37afcd2daa50271ca'; // the USDG holder moved from on the fork only
const PAIR_NAME = 'ETH/USDG@10';
const MAX = 2n ** 256n - 1n;

let n = 0;
const realFetch = globalThis.fetch;
async function rpc(method, params = []) {
  const res = await realFetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++n, method, params }) });
  const body = await res.json();
  if (body.error) throw Object.assign(new Error(`${method}: ${body.error.message}`), { data: body.error.data });
  return body.result;
}
const request = ({ method, params }) => rpc(method, params);
const hex = (v) => '0x' + BigInt(v).toString(16);
const view = (address, contract, name, args = []) => readContract(request, { address, contract, name, args });
const gasUsed = [];
async function send(from, { to, data, value = '0' }, label = '') {
  const hash = await rpc('eth_sendTransaction', [{ from, to, data, value: hex(value) }]);
  // a forking anvil fetches the state a transaction touches from Robinhood Chain first, which can take a while
  for (let i = 0; i < 1200; i++) {
    const r = await rpc('eth_getTransactionReceipt', [hash]);
    if (r) {
      assert.equal(r.status, '0x1', `${label || to} reverted`);
      gasUsed.push([label, Number(r.gasUsed)]);
      return r;
    }
    await new Promise((ok) => setTimeout(ok, 100));
  }
  throw new Error(`no receipt for ${hash}`);
}
async function deadline() { return Number((await rpc('eth_getBlockByNumber', ['latest', false])).timestamp) + 3600; }

// the MCP server's own HTTP handler (api/mcp.js default export, its node = RH_RPC_URL), called with a plain request
let handler;
let id = 0;
async function tool(name, args) {
  for (let attempt = 1; ; attempt++) {
    const req = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }) };
    let text = '';
    const res = { setHeader() {}, end(s) { text = s || ''; }, set statusCode(v) { assert.equal(v, 200); } };
    await handler(req, res);
    const r = JSON.parse(text).result;
    const c = r.content[0].text;
    // a cold fork can take longer than the server's 9 s node timeout to fetch state: that, and only that, is retried
    if (r.isError && /^Could not read Robinhood Chain right now/.test(c) && attempt < 6) { console.log(`  (${name}: cold fork, retry ${attempt}: ${c.slice(0, 120)})`); continue; }
    assert.equal(r.isError, false, `${name}: ${c}`);
    return JSON.parse(c);
  }
}
// every JSON-RPC method the MCP server sends to the fork (its fetch calls are watched; the test's own go elsewhere)
const methods = [];

test('Agentic DLMM on an anvil fork: plan_position, out of range, plan_rebalance replace', { skip: !RPC && 'set DLMM_FORK_RPC (tools/agent-fork.sh does)', timeout: 600_000 }, async (t) => {
  assert.equal(Number(await rpc('eth_chainId')), 4663, 'the fork answers as Robinhood Chain');
  assert.notEqual(await rpc('eth_getCode', [DEP.router, 'latest']), '0x', 'the live router is on this fork');
  process.env.RH_RPC_URL = RPC; // api/mcp.js reads its node from here when it loads
  globalThis.fetch = async (url, init) => {
    if (String(url) === RPC && init?.body) for (const m of [].concat(JSON.parse(init.body))) methods.push(m.method);
    return realFetch(url, init);
  };
  t.after(() => { globalThis.fetch = realFetch; });
  handler = (await import('../../../api/mcp.js')).default;

  let PAIR, oldIds, lo, hi;
  let broken = null; // a later step means nothing once an earlier one failed
  const step = (name, fn) => t.test(name, async (st) => {
    if (broken) return st.skip(`after "${broken}" failed`);
    try { await fn(st); } catch (e) { broken = name; throw e; }
  });
  const rules = { defaults: { strategy: 'curve', binsLeft: 5, binsRight: 5 }, pools: [] };

  await step('fund two fresh addresses on the fork (ETH by anvil_setBalance, USDG from a holder)', async () => {
    for (const a of [USER, TRADER]) {
      assert.equal(await rpc('eth_getCode', [a, 'latest']), '0x', `${a} has no code`);
      await rpc('anvil_setBalance', [a, hex(100n * 10n ** 18n)]);
      await rpc('anvil_impersonateAccount', [a]);
    }
    await rpc('anvil_impersonateAccount', [POOL_WETH_USDG_V3]);
    await rpc('anvil_setBalance', [POOL_WETH_USDG_V3, hex(10n ** 18n)]);
    await send(POOL_WETH_USDG_V3, { to: USDG, data: encodeCall('ERC20', 'transfer', [USER, 500n * 10n ** 6n]) }, 'fund USER');
    await send(POOL_WETH_USDG_V3, { to: USDG, data: encodeCall('ERC20', 'transfer', [TRADER, 3000n * 10n ** 6n]) }, 'fund TRADER');
    await rpc('anvil_stopImpersonatingAccount', [POOL_WETH_USDG_V3]);
    assert.equal(await view(USDG, 'ERC20', 'balanceOf', [USER]), 500n * 10n ** 6n);
    console.log(`  fork block ${Number(await rpc('eth_blockNumber'))}, user ${USER}, trader ${TRADER}`);
    // warm the fork: the reads the MCP tools make, once without a timeout, so anvil holds that state locally
    const info = await view(DEP.factory, 'LBFactory', 'getLBPairInformation', [WETH, USDG, 10]);
    await view(DEP.lens, 'PalantiusLens', 'getPairs', [0, 100]);
    await view(DEP.lens, 'PalantiusLens', 'getNonEmptyBins', [info.LBPair, 0, 16777215, 1001]);
    await view(DEP.multicall3, 'Multicall3', 'getEthBalance', [USER]);
    await view(info.LBPair, 'LBPair', 'isApprovedForAll', [USER, DEP.router]);
    await view(USDG, 'ERC20', 'allowance', [USER, DEP.router]);
  });

  await step('plan_position: Curve over 11 bins on the live WETH/USDG pool, sent as planned', async () => {
    const plan = await tool('plan_position', { pair: PAIR_NAME, owner: USER, strategy: 'curve', binsLeft: 5, binsRight: 5, amountX: '0.05', amountY: '80' });
    PAIR = plan.pair;
    rules.pools = [{ pair: PAIR, maxAmountX: '1000000000000000000', maxAmountY: '1000000000' }];
    assert.equal(plan.add.binCount, '11');
    assert.equal(plan.warnings, undefined);
    assert.deepEqual(plan.transactions.map((x) => x.data.slice(0, 10)), [fn('ERC20', 'approve').selector, fn('LBRouter', 'addLiquidityNATIVE').selector]);
    for (const [i, x] of plan.transactions.entries()) {
      assert.equal(x.chainId, 4663);
      await send(USER, x, `plan_position tx ${i + 1}`);
    }
    const pos = await tool('get_position', { pair: PAIR, owner: USER });
    assert.equal(pos.hasPosition, true);
    assert.equal(pos.inRange, true);
    assert.equal(pos.bins.length, 11);
    lo = Number(pos.range.lo); hi = Number(pos.range.hi);
    assert.equal(hi - lo, 10);
    oldIds = pos.bins.map((b) => Number(b.id));
    console.log(`  placed: ${pos.bins.length} bins ${lo}..${hi}, active ${pos.activeId}, ${pos.totals.x} WETH + ${pos.totals.y} USDG`);
    const hold = await tool('plan_rebalance', { pair: PAIR, owner: USER, rules });
    assert.equal(hold.decision, 'hold');
    assert.match(hold.reason, /^in range/);
  });

  await step('a trader adds depth below the range and sells ETH until the active bin is below it', async () => {
    const step = Number(await view(PAIR, 'LBPair', 'getBinStep'));
    const a0 = Number(await view(PAIR, 'LBPair', 'getActiveId'));
    // USDG depth over lo-15 .. lo-1 (bins below the active bin take token Y)
    await send(TRADER, { to: USDG, data: encodeCall('ERC20', 'approve', [DEP.router, MAX]) }, 'trader approve');
    const depth = buildDistribution({ strategy: 'spot', activeId: a0, minId: lo - 15, maxId: lo - 1, amountX: 0n, amountY: 2000n * 10n ** 6n });
    const lp = liquidityParameters({ tokenX: WETH, tokenY: USDG, binStep: step, amountX: 0n, amountY: 2000n * 10n ** 6n, distribution: depth, to: TRADER, deadline: await deadline() });
    await send(TRADER, { to: DEP.router, data: encodeCall('LBRouter', 'addLiquidity', [lp]) }, 'trader depth');
    // take every USDG from the active bin down to lo-7, and half of lo-8: the active bin lands at lo-8
    const target = lo - 8;
    const bins = await view(DEP.lens, 'PalantiusLens', 'getBins', [PAIR, target, a0]);
    const out = bins.filter((b) => b.id > target).reduce((s, b) => s + BigInt(b.reserveY), 0n) + BigInt(bins.find((b) => b.id === target).reserveY) / 2n;
    const q = await view(DEP.router, 'LBRouter', 'getSwapIn', [PAIR, out, true]);
    assert.equal(BigInt(q.amountOutLeft), 0n);
    await send(TRADER, { to: DEP.router, data: encodeCall('LBRouter', 'swapExactNATIVEForTokens', [0n, swapPath([WETH, USDG], [step]), TRADER, await deadline()]), value: BigInt(q.amountIn).toString() }, 'trader swap');
    const a1 = Number(await view(PAIR, 'LBPair', 'getActiveId'));
    console.log(`  swap: ${Number(q.amountIn) / 1e18} ETH in, active bin ${a0} -> ${a1} (range ${lo}..${hi})`);
    assert.ok(a1 < lo - 6, `active bin ${a1} is more than 6 bins below the range ${lo}..${hi}`);
    const pos = await tool('get_position', { pair: PAIR, owner: USER });
    assert.equal(pos.inRange, false);
    assert.equal(pos.outside.side, 'below');
    assert.equal(Number(pos.outside.distance), lo - a1);
    assert.equal(pos.totals.y, '0', 'every bin above the active one holds token X only');
  });

  await step('plan_rebalance says replace; its transactions land; the old bins are empty and the new range holds the active bin', async () => {
    const plan = await tool('plan_rebalance', { pair: PAIR, owner: USER, rules });
    assert.equal(plan.decision, 'replace', plan.reason);
    assert.equal(plan.position.outside.side, 'below');
    assert.deepEqual(plan.remove.ids, oldIds.map(String));
    assert.equal(plan.add.amountXRaw, plan.remove.expectedXRaw, 'under the budget: what comes back goes back');
    assert.equal(plan.add.amountYRaw, '0');
    const sel = plan.transactions.map((x) => x.data.slice(0, 10));
    assert.deepEqual(sel, [fn('LBPair', 'approveForAll').selector, fn('LBRouter', 'removeLiquidityNATIVE').selector, fn('LBRouter', 'addLiquidityNATIVE').selector]);
    const ethBefore = BigInt(await rpc('eth_getBalance', [USER, 'latest']));
    for (const [i, x] of plan.transactions.entries()) {
      await send(USER, x, `plan_rebalance tx ${i + 1}`);
      if (sel[i] === fn('LBRouter', 'removeLiquidityNATIVE').selector) {
        const left = await view(PAIR, 'LBPair', 'balanceOfBatch', [oldIds.map(() => USER), oldIds]);
        assert.ok(left.every((b) => BigInt(b) === 0n), 'after the removal every old bin is empty for the owner');
      }
    }
    const a = Number(await view(PAIR, 'LBPair', 'getActiveId'));
    const pos = await tool('get_position', { pair: PAIR, owner: USER });
    assert.equal(pos.hasPosition, true);
    assert.equal(pos.inRange, true);
    const nlo = Number(pos.range.lo), nhi = Number(pos.range.hi);
    assert.ok(nlo <= a && a <= nhi, `new range ${nlo}..${nhi} holds active bin ${a}`);
    assert.ok(nhi < lo, 'the new range is clear of the old one');
    const left = await view(PAIR, 'LBPair', 'balanceOfBatch', [oldIds.map(() => USER), oldIds]);
    assert.ok(left.every((b) => BigInt(b) === 0n), 'the old bins stay empty');
    const ethAfter = BigInt(await rpc('eth_getBalance', [USER, 'latest']));
    console.log(`  replaced: ${oldIds.length} bins ${lo}..${hi} removed, ${pos.bins.length} bins ${nlo}..${nhi} placed around active ${a}; ${pos.totals.x} WETH + ${pos.totals.y} USDG; ETH spent on gas ${Number(ethBefore - ethAfter) / 1e18}`);
    const again = await tool('plan_rebalance', { pair: PAIR, owner: USER, rules, lastActionAt: Math.floor(Date.now() / 1000) });
    assert.equal(again.decision, 'hold');
    assert.match(again.reason, /^in range/);
  });

  await step('the MCP side only ever read: eth_call and eth_blockNumber', () => {
    assert.ok(methods.length > 10);
    assert.deepEqual([...new Set(methods)].filter((m) => m !== 'eth_call' && m !== 'eth_blockNumber'), []);
    console.log(`  MCP node calls: ${methods.length} (${[...new Set(methods)].join(', ')}); gas used: ${gasUsed.map(([l, g]) => `${l} ${g}`).join(', ')}`);
    for (const a of [USER, TRADER]) rpc('anvil_stopImpersonatingAccount', [a]).catch(() => {});
  });
});
