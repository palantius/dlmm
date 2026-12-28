// Fork only: opens three pools from the fork's test wallet at the prices Uniswap v3 shows, adds liquidity in each shape and
// swaps through them, so every page has something real to show.  node tools/seed-fork.mjs  (needs anvil on 8745)
import { readFileSync } from 'node:fs';
import { createPublicClient, createWalletClient, http, parseAbi, parseUnits, maxUint256 } from 'viem';
import { ABI } from '../js/dlmm/abi.js';
import { buildDistribution } from '../js/dlmm/strategy.js';
import { idFromPrice } from '../js/dlmm/math.js';
const RPC = process.env.PAL_FORK_RPC || 'http://127.0.0.1:8745';
if (!/127\.0\.0\.1|localhost/.test(RPC)) throw new Error('a local fork only');
const me = '0x00000000000000000000000000000000000fa11a', D = JSON.parse(readFileSync(new URL('../data/deployments.fork.json', import.meta.url)));
const chain = { id: 4663, name: 'fork', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain, transport: http(RPC, { timeout: 60000 }) }), w = createWalletClient({ account: me, chain, transport: http(RPC, { timeout: 60000 }) });
const abi = (n) => ABI[n], erc = parseAbi(['function approve(address,uint256) returns (bool)', 'function balanceOf(address) view returns (uint256)']);
const v3 = parseAbi(['function getPool(address,address,uint24) view returns (address)', 'function slot0() view returns (uint160,int24,uint16,uint16,uint16,uint8,bool)', 'function liquidity() view returns (uint128)', 'function token0() view returns (address)']);
const T = { USDG: ['0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168', 6], WETH: [D.wnative, 18], NVDA: ['0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC', 18], TSLA: ['0x322F0929c4625eD5bAd873c95208D54E1c003b2d', 18] };
const send = async (o) => { const h = await w.writeContract({ gas: 12_000_000n, ...o }); const r = await pub.waitForTransactionReceipt({ hash: h }); if (r.status !== 'success') throw new Error(`${o.functionName} failed`); return r; };
async function price(sym) {
  let best = [0n, 0];
  for (const fee of [100, 500, 3000, 10000]) {
    const p = await pub.readContract({ address: '0x1f7d7550B1b028f7571E69A784071F0205FD2EfA', abi: v3, functionName: 'getPool', args: [T[sym][0], T.USDG[0], fee] });
    if (/^0x0+$/.test(p)) continue;
    const [s, l, t0] = await Promise.all(['slot0', 'liquidity', 'token0'].map((functionName) => pub.readContract({ address: p, abi: v3, functionName })));
    const raw = (Number(s[0]) / 2 ** 96) ** 2, up = t0.toLowerCase() === T[sym][0].toLowerCase() ? raw : 1 / raw;
    if (l > best[0]) best = [l, up * 10 ** (T[sym][1] - 6)];
  }
  return best[1];
}
for (const [s] of Object.entries(T)) await send({ address: T[s][0], abi: erc, functionName: 'approve', args: [D.router, maxUint256] });
const jump = (sec) => pub.request({ method: 'evm_increaseTime', params: [sec] });
for (const [sym, step, usd, shapes] of [['WETH', 10, 24000, ['curve', 'spot']], ['NVDA', 10, 18000, ['curve', 'bidask']], ['TSLA', 25, 15000, ['spot', 'curve']]]) {
  const px = await price(sym), id = idFromPrice(px, step, 18, 6), X = T[sym][0], Y = T.USDG[0];
  await send({ address: D.factory, abi: abi('LBFactory'), functionName: 'createLBPair', args: [X, Y, id, step] });
  for (const strategy of shapes) {
    const amountY = parseUnits(String(usd / 2), 6), amountX = parseUnits((usd / 2 / px).toFixed(8), 18), n = strategy === 'curve' ? 20 : 25;
    const d = buildDistribution({ strategy, activeId: id, minId: id - n, maxId: id + n, amountX, amountY });
    const p = { tokenX: X, tokenY: Y, binStep: BigInt(step), amountX, amountY, amountXMin: 0n, amountYMin: 0n, activeIdDesired: BigInt(id), idSlippage: 5n, deltaIds: d.deltaIds.map(BigInt), distributionX: d.distributionX, distributionY: d.distributionY, to: me, refundTo: me, deadline: 99999999999n };
    await (sym === 'WETH' ? send({ address: D.router, abi: abi('LBRouter'), functionName: 'addLiquidityNATIVE', args: [p], value: amountX }) : send({ address: D.router, abi: abi('LBRouter'), functionName: 'addLiquidity', args: [p] }));
  }
  let up = true;
  for (let i = 0; i < 16; i++) {
    await jump(300 + (i * 137) % 900);
    const usdIn = usd * (.02 + ((i * 7) % 11) / 90), path = (a, b) => ({ pairBinSteps: [BigInt(step)], versions: [3], tokenPath: [a, b] });
    up = (i * 5) % 7 < 4 ? !up : up;
    if (up) await send({ address: D.router, abi: abi('LBRouter'), functionName: 'swapExactTokensForTokens', args: [parseUnits(usdIn.toFixed(2), 6), 0n, path(Y, X), me, 99999999999n] });
    else if (sym === 'WETH') await send({ address: D.router, abi: abi('LBRouter'), functionName: 'swapExactNATIVEForTokens', args: [0n, path(X, Y), me, 99999999999n], value: parseUnits((usdIn / px).toFixed(8), 18) });
    else await send({ address: D.router, abi: abi('LBRouter'), functionName: 'swapExactTokensForTokens', args: [parseUnits((usdIn / px).toFixed(8), 18), 0n, path(X, Y), me, 99999999999n] });
  }
  console.log(sym, 'opened at', px.toFixed(2), 'step', step);
}
