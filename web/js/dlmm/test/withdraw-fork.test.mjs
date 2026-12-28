// Withdrawing part of a position, on a local anvil fork of Robinhood Chain against the live Palantius contracts
// (data/deployments.json). By hand, with anvil forking Robinhood Chain (tools/rpc-local.mjs relays to it here):
//   DLMM_FORK_RPC=http://127.0.0.1:8745 node --test js/dlmm/test/withdraw-fork.test.mjs
// Skipped without DLMM_FORK_RPC, and it refuses any node that is not anvil answering as chain 4663.
//
// The owner signs every one of its transactions with a throwaway key made in memory for this run, the way a browser
// wallet would: eth_sendRawTransaction to the fork. Signing uses viem's accounts module from agent/node_modules
// (cd agent && npm install) or the file PAL_VIEM_ACCOUNTS names; without either the test is skipped.
// The key is funded on the fork only and never printed. Token balances for the test come from a USDG holder
// (impersonated) and, for NVDA, from a write into the token's storage on the fork.
//
// For two pools, one with WETH (removeLiquidityNATIVE) and one token/token (removeLiquidity):
//   1. the owner adds Curve liquidity over 11 bins
//   2. three withdrawals from part of it, each built by withdrawSelection + removeLiquidityCall from fresh lens reads:
//      token X only (the bins above the active bin) at 50%, a 4-bin range on both sides at 25%, token Y only at 100%
//   3. after each, every selected bin lost exactly the shares sent, every other bin kept all of its shares, and the
//      wallet received exactly the expected amounts (ETH counted net of the gas paid)
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { encodeCall, readContract, liquidityParameters, withdrawSelection, removeLiquidityCall } from '../calls.js';
import { buildDistribution } from '../strategy.js';

const RPC = process.env.DLMM_FORK_RPC;
const DEP = JSON.parse(readFileSync(new URL('../../../data/deployments.json', import.meta.url), 'utf8'));
const VIEM = process.env.PAL_VIEM_ACCOUNTS || fileURLToPath(new URL('../../../agent/node_modules/viem/_esm/accounts/index.js', import.meta.url));
const WETH = '0x0bd7d308f8e1639fab988df18a8011f41eacad73';
const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168';
const NVDA = '0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec'; // the NVDA stock token, 18 dp
const HOLDER = '0x52e65b17fb6e5ba00ed806f37afcd2daa50271ca'; // Uniswap v3 WETH/USDG: USDG moved from it on the fork only
const MAX = 2n ** 256n - 1n;
const SLIP = 50;

let n = 0;
async function rpc(method, params = []) {
  const res = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++n, method, params }) });
  const body = await res.json();
  if (body.error) throw Object.assign(new Error(`${method}: ${body.error.message}`), { data: body.error.data });
  return body.result;
}
const hex = (v) => '0x' + BigInt(v).toString(16);
const word = (v) => BigInt(v).toString(16).padStart(64, '0');
const view = (address, contract, name, args = []) => readContract(({ method, params }) => rpc(method, params), { address, contract, name, args });
async function receipt(hash, label) {
  for (let i = 0; i < 1200; i++) {
    const r = await rpc('eth_getTransactionReceipt', [hash]);
    if (r) { assert.equal(r.status, '0x1', `${label} reverted`); return r; }
    await new Promise((ok) => setTimeout(ok, 100));
  }
  throw new Error(`no receipt for ${label}`);
}
const deadline = async () => Number((await rpc('eth_getBlockByNumber', ['latest', false])).timestamp) + 1200;

test('withdrawing part of a position on an anvil fork, signed with a throwaway key', { skip: !RPC && 'set DLMM_FORK_RPC (tools/agent-fork.sh does)', timeout: 900_000 }, async (t) => {
  const client = String(await rpc('web3_clientVersion'));
  assert.match(client, /anvil/i, 'refused: not an anvil node');
  assert.equal(Number(await rpc('eth_chainId')), 4663, 'the fork answers as Robinhood Chain');
  assert.notEqual(await rpc('eth_getCode', [DEP.router, 'latest']), '0x', 'the live router is on this fork');
  if (!existsSync(VIEM)) return t.skip('viem is missing: cd agent && npm install, or set PAL_VIEM_ACCOUNTS');
  const { generatePrivateKey, privateKeyToAccount } = await import(pathToFileURL(VIEM).href);
  const KEY = generatePrivateKey(); // this run only, in memory
  const owner = privateKeyToAccount(KEY);
  const OWNER = owner.address.toLowerCase();
  let nonce = 0;
  const gasPaid = { eth: 0n };
  // the owner's transactions: estimated, signed locally, sent raw to the fork, as a wallet sends them
  async function sign(to, data, value = 0n, label = '') {
    const tx = { from: OWNER, to, data, value: hex(value) };
    const gas = (BigInt(await rpc('eth_estimateGas', [tx])) * 13n) / 10n;
    const base = BigInt((await rpc('eth_getBlockByNumber', ['latest', false])).baseFeePerGas || '0x0');
    const raw = await owner.signTransaction({ chainId: 4663, type: 'eip1559', nonce: nonce++, to, data, value: BigInt(value), gas, maxFeePerGas: base * 2n + 1n, maxPriorityFeePerGas: 0n });
    const r = await receipt(await rpc('eth_sendRawTransaction', [raw]), label);
    assert.equal(r.from.toLowerCase(), OWNER);
    gasPaid.eth += BigInt(r.gasUsed) * BigInt(r.effectiveGasPrice);
    return r;
  }

  let broken = null;
  const step = (name, fn) => t.test(name, async (st) => {
    if (broken) return st.skip(`after "${broken}" failed`);
    try { await fn(st); } catch (e) { broken = name; throw e; }
  });

  await step('fund the throwaway owner on the fork: ETH, USDG from a holder, NVDA written into storage', async () => {
    assert.equal(await rpc('eth_getCode', [OWNER, 'latest']), '0x', 'a fresh address');
    nonce = Number(await rpc('eth_getTransactionCount', [OWNER, 'latest']));
    await rpc('anvil_setBalance', [OWNER, hex(5n * 10n ** 18n)]);
    await rpc('anvil_impersonateAccount', [HOLDER]);
    await rpc('anvil_setBalance', [HOLDER, hex(10n ** 18n)]);
    const h = await rpc('eth_sendTransaction', [{ from: HOLDER, to: USDG, data: encodeCall('ERC20', 'transfer', [OWNER, 400n * 10n ** 6n]) }]);
    await receipt(h, 'fund USDG');
    await rpc('anvil_stopImpersonatingAccount', [HOLDER]);
    // NVDA: find its balances slot (OpenZeppelin v5's ERC-7201 slot, then plain slots) and write 10 NVDA
    const probe = 0x5eed5eed5eed5eedn;
    let done = false;
    for (const slot of [0x52c63247e1f47db19d5ce0460030c497f067ca4cebf71ba98eeadabe20bace00n, ...Array.from({ length: 31 }, (_, i) => BigInt(i))]) {
      const key = await rpc('web3_sha3', ['0x' + word(OWNER) + word(slot)]);
      const got = await rpc('eth_call', [{ to: NVDA, data: '0x70a08231' + word(OWNER) }, 'latest', { [NVDA]: { stateDiff: { [key]: '0x' + word(probe) } } }]).catch(() => '0x');
      if (got !== '0x' && BigInt(got) === probe) { await rpc('anvil_setStorageAt', [NVDA, key, '0x' + word(10n * 10n ** 18n)]); done = true; break; }
    }
    assert.ok(done, 'found the NVDA balances slot');
    assert.equal(await view(USDG, 'ERC20', 'balanceOf', [OWNER]), 400n * 10n ** 6n);
    assert.equal(await view(NVDA, 'ERC20', 'balanceOf', [OWNER]), 10n * 10n ** 18n);
    console.log(`  fork block ${Number(await rpc('eth_blockNumber'))}; owner is a fresh key made for this run`);
  });

  const pools = [
    { name: 'WETH/USDG bin step 10 (removeLiquidityNATIVE)', x: WETH, y: USDG, binStep: 10, ax: 3n * 10n ** 16n, ay: 60n * 10n ** 6n, native: true },
    { name: 'NVDA/USDG bin step 20 (removeLiquidity)', x: NVDA, y: USDG, binStep: 20, ax: 2n * 10n ** 18n, ay: 120n * 10n ** 6n, native: false },
  ];
  for (const P of pools) {
    let pair, ids;
    const bal = async () => ({
      x: P.native ? BigInt(await rpc('eth_getBalance', [OWNER, 'latest'])) : await view(P.x, 'ERC20', 'balanceOf', [OWNER]),
      y: await view(P.y, 'ERC20', 'balanceOf', [OWNER]),
    });
    const shares = async () => (await view(pair, 'LBPair', 'balanceOfBatch', [ids.map(() => OWNER), ids])).map(BigInt);

    await step(`${P.name}: add Curve over 11 bins`, async () => {
      pair = (await view(DEP.factory, 'LBFactory', 'getLBPairInformation', [P.x, P.y, P.binStep])).LBPair;
      assert.match(pair, /^0x[0-9a-f]{40}$/);
      const active = Number(await view(pair, 'LBPair', 'getActiveId'));
      if (!P.native) await sign(P.x, encodeCall('ERC20', 'approve', [DEP.router, MAX]), 0n, 'approve X');
      await sign(P.y, encodeCall('ERC20', 'approve', [DEP.router, MAX]), 0n, 'approve Y');
      const d = buildDistribution({ strategy: 'curve', activeId: active, binsLeft: 5, binsRight: 5, amountX: P.ax, amountY: P.ay });
      assert.equal(d.ids.length, 11);
      const lp = liquidityParameters({ tokenX: P.x, tokenY: P.y, binStep: P.binStep, amountX: P.ax, amountY: P.ay, distribution: d, to: OWNER, deadline: await deadline() });
      await sign(DEP.router, encodeCall('LBRouter', P.native ? 'addLiquidityNATIVE' : 'addLiquidity', [lp]), P.native ? P.ax : 0n, 'add');
      ids = d.ids;
      const s = await shares();
      assert.ok(s.every((v) => v > 0n), 'every bin of the range holds shares');
      await sign(pair, encodeCall('LBPair', 'approveForAll', [DEP.router, true]), 0n, 'approveForAll');
      console.log(`  ${P.name}: 11 bins ${ids[0]}..${ids[10]} around active ${active}`);
    });

    const cases = [
      { label: 'token X only, 50%', pick: (a) => ({ side: 'x', percent: 50 }), check: (s, a) => s.ids.every((id) => id > a) && s.expectedY === 0n },
      { label: 'four bins across the price, both tokens, 25%', pick: (a) => ({ side: 'both', minId: a - 2, maxId: a + 1, percent: 25 }), check: (s, a) => s.ids.length === 4 && s.ids.includes(a) },
      { label: 'token Y only, 100%', pick: (a) => ({ side: 'y', percent: 100 }), check: (s, a) => s.ids.every((id) => id < a) && s.expectedX === 0n },
    ];
    for (const c of cases) {
      await step(`${P.name}: withdraw ${c.label}`, async () => {
        const active = Number(await view(pair, 'LBPair', 'getActiveId'));
        const userBins = await view(DEP.lens, 'PalantiusLens', 'getUserBins', [pair, OWNER, ids[0], ids[ids.length - 1]]);
        const sel = withdrawSelection({ bins: userBins, activeId: active, ...c.pick(active) });
        assert.ok(sel.ids.length > 0, 'something selected');
        assert.ok(c.check(sel, active), `the selection fits "${c.label}": ${sel.ids.join(',')}`);
        assert.deepEqual(sel.skipped, []);
        const call = removeLiquidityCall({ tokenX: P.x, tokenY: P.y, binStep: P.binStep, wnative: DEP.wnative, ...sel, slippageBps: SLIP, to: OWNER, deadline: await deadline() });
        assert.equal(call.name, P.native ? 'removeLiquidityNATIVE' : 'removeLiquidity');
        const before = await shares(), b0 = await bal(), g0 = gasPaid.eth;
        await sign(DEP.router, call.data, 0n, `withdraw ${c.label}`);
        const after = await shares(), b1 = await bal(), gas = gasPaid.eth - g0;
        ids.forEach((id, i) => {
          const k = sel.ids.indexOf(id);
          assert.equal(after[i], k < 0 ? before[i] : before[i] - sel.amounts[k], `bin ${id} shares`);
        });
        const gotX = b1.x - b0.x + (P.native ? gas : 0n), gotY = b1.y - b0.y;
        assert.equal(gotX, sel.expectedX, 'token X received, exactly as previewed');
        assert.equal(gotY, sel.expectedY, 'token Y received, exactly as previewed');
        assert.ok(gotX >= call.minX && gotY >= call.minY);
        console.log(`  ${c.label}: ${sel.ids.length} bins (${sel.ids[0]}..${sel.ids[sel.ids.length - 1]}), got ${gotX} raw X + ${gotY} raw Y, as previewed; other bins untouched`);
      });
    }

    await step(`${P.name}: what is left is the rest of the position`, async () => {
      const active = Number(await view(pair, 'LBPair', 'getActiveId'));
      const s = await shares();
      ids.forEach((id, i) => { if (id < active) assert.equal(s[i], 0n, `Y bin ${id} emptied`); });
      assert.ok(s.some((v) => v > 0n), 'bins at and above the price still hold shares');
    });
  }

  await step('the key never left this process: every owner transaction was signed here and sent raw', async () => {
    assert.ok(nonce >= 12, `${nonce} owner transactions`);
    assert.equal(Number(await rpc('eth_getTransactionCount', [OWNER, 'latest'])), nonce);
  });
});
