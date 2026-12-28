// Cross-check js/dlmm against the real contracts on a local anvil fork of Robinhood Chain with the rehearsal deployed.
// tools/rehearse.sh runs it; by hand:
//   DLMM_FORK_RPC=http://127.0.0.1:8733 DLMM_DEPLOYMENTS=data/deployments.rehearsal.json \
//     node --test js/dlmm/test/router-fork.test.mjs
// Skipped without DLMM_FORK_RPC. It only ever talks to that local fork (anvil_* methods, impersonation).
// The fork has to be recent: anvil reads untouched state from the chain at its fork block, and the public Robinhood
// Chain RPC keeps state for only about the last 10 minutes (~6,000 blocks), so run this soon after anvil starts.
//
// For each strategy, strategy.js builds the distribution, calls.js encodes addLiquidity, the transaction goes through
// LBRouter, and every bin's reserve change read back through PalantiusLens must equal previewAmounts() exactly
// (the active bin: reserve change + protocol composition fee = amount). Then a one-sided deposit, a swap checked
// against LBRouter.getSwapOut and LBQuoter, and a full withdrawal checked against the lens.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildDistribution, previewAmounts, validateDistribution, STRATEGIES } from '../strategy.js';
import { encodeCall, liquidityParameters, swapPath, readContract, withSlippage } from '../calls.js';
import { getIdFromPrice128, getPriceFromId128 } from '../math.js';

const RPC = process.env.DLMM_FORK_RPC;
const DEP_FILE = process.env.DLMM_DEPLOYMENTS || new URL('../../../data/deployments.rehearsal.json', import.meta.url);
// A fresh address, impersonated on the fork. Not anvil's dev account 0: on Robinhood Chain that one carries an
// EIP-7702 delegation.
const USER = '0xb51dbdbed110c347515bd52a5237b385802d2c45';
const WETH = '0x0bd7d308f8e1639fab988df18a8011f41eacad73'; // the router's wrapped native, 18 dp
const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168'; // Global Dollar, 6 dp
// Uniswap v3 WETH/USDG 0.01% pool (token0 = WETH): the opening price, and the USDG holder impersonated on the fork only
// (USDG packs each balance into 64 bits of a slot, so it is moved from a holder rather than written into storage).
const POOL_WETH_USDG = '0x52e65b17fb6e5ba00ed806f37afcd2daa50271ca';
const BIN_STEP = 15;
const ZERO_SHARES = '0x9931a6ae'; // LBPair__ZeroShares(uint24)
const MAX = 2n ** 256n - 1n;

let n = 0;
async function rpc(method, params = []) {
  const res = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++n, method, params }) });
  const body = await res.json();
  if (body.error) {
    const e = new Error(`${method}: ${body.error.message}`);
    e.data = body.error.data;
    throw e;
  }
  return body.result;
}
const request = ({ method, params }) => rpc(method, params);
const hex = (v) => '0x' + BigInt(v).toString(16);
const view = (address, contract, name, args = []) => readContract(request, { address, contract, name, args });
async function send(to, data, from = USER, value = 0n) {
  const hash = await rpc('eth_sendTransaction', [{ from, to, data, value: hex(value) }]);
  // anvil (forking) can hand back the hash a moment before the receipt is queryable
  for (let i = 0; i < 50; i++) {
    const r = await rpc('eth_getTransactionReceipt', [hash]);
    if (r) {
      assert.equal(r.status, '0x1', `transaction to ${to} reverted`);
      return r;
    }
    await new Promise((ok) => setTimeout(ok, 100));
  }
  throw new Error(`no receipt for ${hash}`);
}
async function bins(pair, minId, maxId) {
  const m = new Map();
  for (const b of await view(D.lens, 'PalantiusLens', 'getBins', [pair, minId, maxId])) m.set(b.id, { x: BigInt(b.reserveX), y: BigInt(b.reserveY) });
  return m;
}
async function protocolFees(pair) {
  const p = await view(pair, 'LBPair', 'getProtocolFees');
  return { x: BigInt(p.protocolFeeX), y: BigInt(p.protocolFeeY) };
}
const bal = (token, who = USER) => view(token, 'ERC20', 'balanceOf', [who]);
const word = async (to, selector, i = 0) => BigInt('0x' + (await rpc('eth_call', [{ to, data: selector }, 'latest'])).slice(2 + 64 * i, 66 + 64 * i));
async function deadline() {
  const b = await rpc('eth_getBlockByNumber', ['latest', false]);
  return Number(b.timestamp) + 3600;
}

let D;
let PAIR;
let PRICE128; // raw USDG per raw WETH (128.128) at the pair's active bin

test('router cross-check on an anvil fork', { skip: !RPC && 'set DLMM_FORK_RPC (tools/rehearse.sh does)' }, async (t) => {
  D = JSON.parse(readFileSync(DEP_FILE, 'utf8'));
  assert.equal(Number(await rpc('eth_chainId')), 4663, 'the fork answers as Robinhood Chain');
  assert.notEqual(await rpc('eth_getCode', [D.router, 'latest']), '0x', 'the rehearsal is deployed on this fork');

  await t.test('fund a fresh account: wrap ETH, take USDG from the Uniswap v3 WETH/USDG pool (fork only)', async () => {
    await rpc('anvil_setBalance', [USER, hex(10n ** 21n)]);
    await rpc('anvil_impersonateAccount', [USER]);
    await send(WETH, encodeCall('WNATIVE', 'deposit', []), USER, 5n * 10n ** 18n);
    await rpc('anvil_impersonateAccount', [POOL_WETH_USDG]);
    await rpc('anvil_setBalance', [POOL_WETH_USDG, hex(10n ** 18n)]);
    await send(USDG, encodeCall('ERC20', 'transfer', [USER, 20_000n * 10n ** 6n]), POOL_WETH_USDG);
    await rpc('anvil_stopImpersonatingAccount', [POOL_WETH_USDG]);
    for (const tk of [WETH, USDG]) await send(tk, encodeCall('ERC20', 'approve', [D.router, MAX]));
    assert.ok((await bal(WETH)) >= 5n * 10n ** 18n);
    assert.ok((await bal(USDG)) >= 20_000n * 10n ** 6n);
  });

  await t.test('create WETH/USDG at bin step 15 through the router, at the Uniswap v3 price', async () => {
    let info = await view(D.factory, 'LBFactory', 'getLBPairInformation', [WETH, USDG, BIN_STEP]);
    if (/^0x0+$/.test(info.LBPair)) {
      assert.equal(await word(POOL_WETH_USDG, '0x0dfe1681'), BigInt(WETH), 'token0() of the v3 pool is WETH');
      const sqrtP = await word(POOL_WETH_USDG, '0x3850c7bd'); // slot0().sqrtPriceX96
      const id = getIdFromPrice128((sqrtP * sqrtP) >> 64n, BIN_STEP); // (sqrtP / 2^96)^2 in 128.128: raw USDG per raw WETH
      await send(D.router, encodeCall('LBRouter', 'createLBPair', [WETH, USDG, id, BIN_STEP]));
      info = await view(D.factory, 'LBFactory', 'getLBPairInformation', [WETH, USDG, BIN_STEP]);
    }
    PAIR = info.LBPair;
    assert.ok(!/^0x0+$/.test(PAIR));
    assert.equal(await view(PAIR, 'LBPair', 'getTokenX'), WETH);
    assert.equal(await view(PAIR, 'LBPair', 'getTokenY'), USDG);
    PRICE128 = getPriceFromId128(Number(await view(PAIR, 'LBPair', 'getActiveId')), BIN_STEP);
    const usd = Number((PRICE128 * 10n ** 18n) >> 128n) / 1e6;
    assert.ok(usd > 100 && usd < 100_000, `WETH at ${usd} USDG`);
  });

  for (const strategy of STRATEGIES) {
    await t.test(`${strategy}: every bin gets exactly what strategy.js previewed`, async () => {
      const amountX = 10n ** 18n; // 1 WETH and its worth in USDG
      const amountY = (amountX * PRICE128) >> 128n;
      const activeId = Number(await view(PAIR, 'LBPair', 'getActiveId'));
      const dist = buildDistribution({ strategy, activeId, binsLeft: 8, binsRight: 8, amountX, amountY });
      assert.deepEqual(validateDistribution(dist), []);
      const pv = previewAmounts(dist, amountX, amountY);
      const before = await bins(PAIR, dist.minId, dist.maxId);
      const pfBefore = await protocolFees(PAIR);
      const params = liquidityParameters({ tokenX: WETH, tokenY: USDG, binStep: BIN_STEP, amountX, amountY, distribution: dist, to: USER, deadline: await deadline() });
      await send(D.router, encodeCall('LBRouter', 'addLiquidity', [params]));
      const after = await bins(PAIR, dist.minId, dist.maxId);
      const pfAfter = await protocolFees(PAIR);
      const got = new Map();
      for (const b of pv.bins) {
        const dx = after.get(b.id).x - before.get(b.id).x;
        const dy = after.get(b.id).y - before.get(b.id).y;
        if (b.id === activeId) {
          assert.equal(dx + (pfAfter.x - pfBefore.x), b.amountX, `active bin X`);
          assert.equal(dy + (pfAfter.y - pfBefore.y), b.amountY, `active bin Y`);
        } else {
          assert.equal(dx, b.amountX, `bin ${b.id} X`);
          assert.equal(dy, b.amountY, `bin ${b.id} Y`);
          got.set(b.id - activeId, b.id > activeId ? dx : dy);
        }
        assert.ok((await view(PAIR, 'LBPair', 'balanceOf', [USER, b.id])) > 0n, `LB token for bin ${b.id}`);
      }
      // the shape, from what the pair actually holds: distance 1..8 on each side
      for (const side of [1, -1]) {
        const seq = [1, 2, 3, 4, 5, 6, 7, 8].map((k) => got.get(side * k));
        for (let k = 1; k < seq.length; k++) {
          // spot: equal up to the 1e18 split's rounding dust (a few parts in 1e18 of the amount)
          if (strategy === 'spot') assert.ok((seq[k] > seq[0] ? seq[k] - seq[0] : seq[0] - seq[k]) * 10n ** 12n <= seq[0], 'spot is flat');
          if (strategy === 'curve') assert.ok(seq[k] < seq[k - 1], 'curve falls away from the price');
          if (strategy === 'bidask') assert.ok(seq[k] > seq[k - 1], 'bidask rises toward the edges');
        }
      }
    });
  }

  await t.test('one-sided deposit: with amounts it lands; the two-sided shape with no Y reverts (ZeroShares)', async () => {
    const amountX = 3n * 10n ** 17n;
    const activeId = Number(await view(PAIR, 'LBPair', 'getActiveId'));
    const naive = buildDistribution({ strategy: 'curve', activeId, binsLeft: 5, binsRight: 5 });
    const bad = liquidityParameters({ tokenX: WETH, tokenY: USDG, binStep: BIN_STEP, amountX, amountY: 0n, distribution: naive, to: USER, deadline: await deadline() });
    await assert.rejects(
      rpc('eth_call', [{ from: USER, to: D.router, data: encodeCall('LBRouter', 'addLiquidity', [bad]) }, 'latest']),
      (e) => String(e.data ?? e.message).includes(ZERO_SHARES.slice(2)),
    );
    const dist = buildDistribution({ strategy: 'curve', activeId, binsLeft: 5, binsRight: 5, amountX, amountY: 0n });
    assert.ok(dist.deltaIds.every((d) => d >= 0));
    const x0 = await bal(WETH);
    const good = liquidityParameters({ tokenX: WETH, tokenY: USDG, binStep: BIN_STEP, amountX, amountY: 0n, distribution: dist, to: USER, deadline: await deadline() });
    await send(D.router, encodeCall('LBRouter', 'addLiquidity', [good]));
    assert.equal(x0 - (await bal(WETH)), previewAmounts(dist, amountX, 0n).usedX);
  });

  await t.test('swap USDG -> WETH exact in: router getSwapOut and the quoter agree with what arrives', async () => {
    const amountIn = 250n * 10n ** 6n;
    const out = await view(D.router, 'LBRouter', 'getSwapOut', [PAIR, amountIn, false]);
    assert.equal(BigInt(out.amountInLeft), 0n);
    const quote = await view(D.quoter, 'LBQuoter', 'findBestPathFromAmountIn', [[USDG, WETH], amountIn]);
    assert.equal(quote.pairs[0], PAIR);
    assert.equal(BigInt(quote.amounts[1]), BigInt(out.amountOut));
    const x0 = await bal(WETH);
    const path = swapPath([USDG, WETH], [BIN_STEP]);
    await send(D.router, encodeCall('LBRouter', 'swapExactTokensForTokens', [amountIn, withSlippage(BigInt(out.amountOut), 10), path, USER, await deadline()]));
    assert.equal((await bal(WETH)) - x0, BigInt(out.amountOut));
  });

  await t.test('withdraw everything: the lens predicts the exact amounts returned', async () => {
    const activeId = Number(await view(PAIR, 'LBPair', 'getActiveId'));
    const mine = await view(D.lens, 'PalantiusLens', 'getUserBins', [PAIR, USER, activeId - 50, activeId + 50]);
    assert.ok(mine.length >= 17);
    const wantX = mine.reduce((s, b) => s + BigInt(b.amountX), 0n);
    const wantY = mine.reduce((s, b) => s + BigInt(b.amountY), 0n);
    await send(PAIR, encodeCall('LBPair', 'approveForAll', [D.router, true]));
    const [x0, y0] = [await bal(WETH), await bal(USDG)];
    await send(D.router, encodeCall('LBRouter', 'removeLiquidity', [
      WETH, USDG, BIN_STEP, withSlippage(wantX, 1), withSlippage(wantY, 1), mine.map((b) => b.id), mine.map((b) => b.balance), USER, await deadline(),
    ]));
    assert.equal((await bal(WETH)) - x0, wantX);
    assert.equal((await bal(USDG)) - y0, wantY);
    assert.equal((await view(D.lens, 'PalantiusLens', 'getUserBins', [PAIR, USER, activeId - 50, activeId + 50])).length, 0);
    await rpc('anvil_stopImpersonatingAccount', [USER]);
  });
});
