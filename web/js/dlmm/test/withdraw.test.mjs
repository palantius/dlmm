// node --test js/dlmm/test/
// A withdrawal from part of a position (withdrawSelection, removeLiquidityCall) and the add panel's auto-fill (matchAmount).
import test from 'node:test';
import assert from 'node:assert/strict';
import { withdrawSelection, removeLiquidityCall, decodeCall, fn, encodeCall } from '../calls.js';
import { matchAmount, buildDistribution, previewAmounts, shapeWeight } from '../strategy.js';
import { getPriceFromId128 } from '../math.js';

const T = '0x1111111111111111111111111111111111111111';
const TSLA = '0x322F0929c4625eD5bAd873c95208D54E1c003b2d';
const USDG = '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168';
const WETH = '0x0bd7d308f8e1639fab988df18a8011f41eacad73';
const DEADLINE = 1796953000;

// cast calldata 'removeLiquidity(address,address,uint16,uint256,uint256,uint256[],uint256[],address,uint256)' TSLA USDG 25 4975 0 '[8379891,8379893]' '[1000,2500]' T 1796953000
const CAST_RM = '0xc22159b6000000000000000000000000322f0929c4625ed5bad873c95208d54e1c003b2d0000000000000000000000005fc5360d0400a0fd4f2af552add042d716f1d1680000000000000000000000000000000000000000000000000000000000000019000000000000000000000000000000000000000000000000000000000000136f0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000012000000000000000000000000000000000000000000000000000000000000001800000000000000000000000001111111111111111111111111111111111111111000000000000000000000000000000000000000000000000000000006b1b53a8000000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000000000000000000000000000007fddf300000000000000000000000000000000000000000000000000000000007fddf5000000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000000000000000000000000000000003e800000000000000000000000000000000000000000000000000000000000009c4';
// cast calldata 'removeLiquidityNATIVE(address,uint16,uint256,uint256,uint256[],uint256[],address,uint256)' USDG 10 9950 0 '[8368250,8368251]' '[777,123456789]' T 1796953000
const CAST_RMN = '0x81c2fdfb0000000000000000000000005fc5360d0400a0fd4f2af552add042d716f1d168000000000000000000000000000000000000000000000000000000000000000a00000000000000000000000000000000000000000000000000000000000026de0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000000000000001600000000000000000000000001111111111111111111111111111111111111111000000000000000000000000000000000000000000000000000000006b1b53a8000000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000000000000000000000000000007fb07a00000000000000000000000000000000000000000000000000000000007fb07b0000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000030900000000000000000000000000000000000000000000000000000000075bcd15';

// an owner's bins in a TSLA/USDG pool around active bin 8379890: one Y bin, the active bin, three X bins (one with a
// single share, one empty)
const ACTIVE = 8379890;
const BINS = [
  { id: 8379893, balance: 5000n, reserveX: 1000n, reserveY: 0n, totalSupply: 5000n },
  { id: 8379889, balance: 5000n, reserveX: 0n, reserveY: 100000n, totalSupply: 10000n },
  { id: 8379890, balance: 3000n, reserveX: 400n, reserveY: 600n, totalSupply: 6000n },
  { id: 8379891, balance: 2000n, reserveX: 9000n, reserveY: 0n, totalSupply: 2000n },
  { id: 8379892, balance: 0n, reserveX: 50n, reserveY: 0n, totalSupply: 10n },
  { id: 8379895, balance: 1n, reserveX: 10n, reserveY: 0n, totalSupply: 10n },
];

test('withdrawSelection: token X only, half of each bin, as LBPair.burn pays it', () => {
  const s = withdrawSelection({ bins: BINS, activeId: ACTIVE, minId: 8379889, maxId: 8379895, side: 'x', percent: 50 });
  assert.deepEqual(s.ids, [8379891, 8379893]);
  assert.deepEqual(s.amounts, [1000n, 2500n]);
  assert.equal(s.expectedX, 4500n + 500n);
  assert.equal(s.expectedY, 0n);
  assert.deepEqual(s.skipped, [8379895], 'half of one share rounds to nothing: left out, not sent');
  assert.deepEqual(s.bins[0], { id: 8379891, amount: 1000n, amountX: 4500n, amountY: 0n });
});

test('withdrawSelection: token Y only takes the bins below the active bin, both takes the active bin too', () => {
  const y = withdrawSelection({ bins: BINS, activeId: ACTIVE, side: 'y', percent: 100 });
  assert.deepEqual(y.ids, [8379889]);
  assert.deepEqual(y.amounts, [5000n]);
  assert.equal(y.expectedY, 50000n);
  assert.equal(y.expectedX, 0n);
  const both = withdrawSelection({ bins: BINS, activeId: ACTIVE, minId: 8379889, maxId: 8379891, percent: 25 });
  assert.deepEqual(both.ids, [8379889, 8379890, 8379891]);
  assert.deepEqual(both.amounts, [1250n, 750n, 500n]);
  assert.equal(both.expectedX, (750n * 400n) / 6000n + (500n * 9000n) / 2000n);
  assert.equal(both.expectedY, (1250n * 100000n) / 10000n + (750n * 600n) / 6000n);
});

test('withdrawSelection: every bin at 100% is the full withdrawal the page sent before (all shares, lens amounts)', () => {
  const all = withdrawSelection({ bins: BINS, activeId: ACTIVE });
  const held = BINS.filter((b) => b.balance > 0n).sort((a, b) => a.id - b.id);
  assert.deepEqual(all.ids, held.map((b) => b.id));
  assert.deepEqual(all.amounts, held.map((b) => b.balance));
  // PalantiusLens._userBin: reserve * balance / totalSupply, rounded down
  assert.equal(all.expectedX, held.reduce((s, b) => s + (b.reserveX * b.balance) / b.totalSupply, 0n));
  assert.equal(all.expectedY, held.reduce((s, b) => s + (b.reserveY * b.balance) / b.totalSupply, 0n));
  assert.deepEqual(all.skipped, []);
});

test('withdrawSelection: input checks and an empty selection', () => {
  assert.throws(() => withdrawSelection({ bins: BINS, activeId: ACTIVE, percent: 0 }), RangeError);
  assert.throws(() => withdrawSelection({ bins: BINS, activeId: ACTIVE, percent: 101 }), RangeError);
  assert.throws(() => withdrawSelection({ bins: BINS, activeId: ACTIVE, percent: 12.5 }), RangeError);
  assert.throws(() => withdrawSelection({ bins: BINS, activeId: ACTIVE, side: 'up' }), RangeError);
  assert.throws(() => withdrawSelection({ bins: [...BINS, BINS[0]], activeId: ACTIVE }), RangeError, 'a bin listed twice');
  const none = withdrawSelection({ bins: BINS, activeId: ACTIVE, minId: 8379896, maxId: 8379900 });
  assert.deepEqual(none.ids, []);
  assert.equal(none.expectedX + none.expectedY, 0n);
  assert.throws(() => removeLiquidityCall({ tokenX: TSLA, tokenY: USDG, binStep: 25, ...none, slippageBps: 50, to: T, deadline: DEADLINE }), RangeError);
});

test('removeLiquidityCall: a partial withdrawal through removeLiquidity equals cast', () => {
  const s = withdrawSelection({ bins: BINS, activeId: ACTIVE, minId: 8379889, maxId: 8379895, side: 'x', percent: 50 });
  const c = removeLiquidityCall({ tokenX: TSLA, tokenY: USDG, binStep: 25, wnative: WETH, ...s, slippageBps: 50, to: T, deadline: DEADLINE });
  assert.equal(c.name, 'removeLiquidity');
  assert.equal(c.minX, 4975n);
  assert.equal(c.minY, 0n);
  assert.equal(c.data, CAST_RM);
  assert.equal(encodeCall('LBRouter', c.name, c.args), c.data, 'args are what js/chain.js send() encodes');
  const back = decodeCall(fn('LBRouter', 'removeLiquidity'), c.data);
  assert.deepEqual(back[5], [8379891n, 8379893n]);
  assert.deepEqual(back[6], [1000n, 2500n]);
});

test('removeLiquidityCall: WETH as token X goes through removeLiquidityNATIVE with the minimums swapped (cast)', () => {
  const active = 8368257;
  const bins = [
    { id: 8368250, balance: 777n, reserveX: 0n, reserveY: 7770n, totalSupply: 777n },
    { id: 8368251, balance: 123456789n, reserveX: 0n, reserveY: 2230n, totalSupply: 123456789n },
    { id: 8368257, balance: 10n, reserveX: 10n, reserveY: 10n, totalSupply: 10n },
    { id: 8368260, balance: 10n, reserveX: 10n, reserveY: 0n, totalSupply: 10n },
  ];
  const s = withdrawSelection({ bins, activeId: active, side: 'y' });
  assert.equal(s.expectedY, 10000n);
  const c = removeLiquidityCall({ tokenX: WETH, tokenY: USDG, binStep: 10, wnative: WETH.toUpperCase().replace('0X', '0x'), ...s, slippageBps: 50, to: T, deadline: DEADLINE });
  assert.equal(c.name, 'removeLiquidityNATIVE');
  assert.equal(c.data, CAST_RMN);
  // token Y as WETH: the token is X and the minimums stay in X, Y order
  const y = removeLiquidityCall({ tokenX: TSLA, tokenY: WETH, binStep: 25, wnative: WETH, ids: [1], amounts: [5n], expectedX: 1000n, expectedY: 2000n, slippageBps: 100, to: T, deadline: DEADLINE });
  assert.equal(y.name, 'removeLiquidityNATIVE');
  assert.deepEqual(y.args.slice(0, 4), [TSLA, 25, 990n, 1980n]);
});

// ---------------------------------------------------------------- auto-fill
const ACT = 8388608 + 1200; // a raw price a little above 1
const STEP = 10;
const price = (id) => Number(getPriceFromId128(id, STEP)) / 2 ** 128;

test('matchAmount: symmetric Spot puts the same value on both sides, at the X bins own prices', () => {
  const ax = 10n ** 18n;
  const ay = matchAmount({ strategy: 'spot', activeId: ACT, binsLeft: 10, binsRight: 10, binStep: STEP, amountX: ax });
  const r = Number(ay) / Number(ax);
  assert.ok(r > price(ACT) && r < price(ACT + 10), `ratio ${r} between the active price and the top bin's`);
  // Spot weights: 0.5 for the active bin, 1 for the rest; the X side's value is the weighted mean of its prices
  let wp = price(ACT) * 0.5;
  for (let i = 1; i <= 10; i++) wp += price(ACT + i);
  assert.ok(Math.abs(r / (wp / 10.5) - 1) < 1e-9);
  // the deposit: each Y bin holds the mean value of the X bins (X bins gain value with their price, one bin step each)
  const d = buildDistribution({ strategy: 'spot', activeId: ACT, binsLeft: 10, binsRight: 10, amountX: ax, amountY: ay });
  const pv = previewAmounts(d, ax, ay);
  const value = (b) => Number(b.amountX) * price(b.id) + Number(b.amountY);
  const at = (id) => value(pv.bins.find((b) => b.id === id));
  assert.ok(at(ACT + 1) < at(ACT - 1) && at(ACT - 1) < at(ACT + 10), 'a Y bin sits between the lowest and highest X bin');
  assert.ok(Math.abs(at(ACT - 1) / at(ACT - 10) - 1) < 1e-9, 'Spot: every Y bin the same');
  assert.ok(Math.abs(at(ACT + 10) / at(ACT + 1) - 1) < 0.0091, 'X bins differ by their prices only (nine steps of 0.1%)');
  // the two sides (the active bin's X with the X side, its Y with the Y side) hold the same value
  const sideX = pv.bins.reduce((s, b) => s + Number(b.amountX) * price(b.id), 0);
  const sideY = pv.bins.reduce((s, b) => s + Number(b.amountY), 0);
  assert.ok(Math.abs(sideX / sideY - 1) < 1e-9, `${sideX} vs ${sideY}`);
});

test('matchAmount: an uneven range or shape splits value by shape weight, and it runs both ways', () => {
  const ax = 123456789012345678n;
  for (const strategy of ['spot', 'curve', 'bidask']) {
    const o = { strategy, activeId: ACT, binsLeft: 5, binsRight: 15, binStep: STEP };
    const ay = matchAmount({ ...o, amountX: ax });
    let wx = 0, wy = 0, wp = 0;
    for (let i = 0; i <= 15; i++) { const w = shapeWeight(strategy, i, 15) / (i ? 1 : 2); wx += w; wp += w * price(ACT + i); }
    for (let i = 0; i <= 5; i++) wy += shapeWeight(strategy, i, 5) / (i ? 1 : 2);
    const want = Number(ax) * (wp / wx) * (wy / wx);
    assert.ok(Math.abs(Number(ay) / want - 1) < 1e-6, `${strategy}: ${ay} vs ${want}`);
    const back = matchAmount({ ...o, amountY: ay });
    assert.ok(Math.abs(Number(back) / Number(ax) - 1) < 1e-12, `${strategy}: round trip ${back}`);
  }
});

test('matchAmount: nothing to match for a one-sided range or a zero amount; input checks', () => {
  assert.equal(matchAmount({ strategy: 'curve', activeId: ACT, minId: ACT + 1, maxId: ACT + 9, binStep: STEP, amountX: 10n }), null);
  assert.equal(matchAmount({ strategy: 'curve', activeId: ACT, minId: ACT - 9, maxId: ACT - 1, binStep: STEP, amountY: 10n }), null);
  assert.equal(matchAmount({ strategy: 'spot', activeId: ACT, binsLeft: 3, binsRight: 3, binStep: STEP, amountX: 0n }), null);
  // the active bin alone: half a bin on each side, so the same value both ways
  const one = matchAmount({ strategy: 'spot', activeId: ACT, binsLeft: 0, binsRight: 0, binStep: STEP, amountX: 10n ** 18n });
  assert.ok(Math.abs(Number(one) / 1e18 / price(ACT) - 1) < 1e-12);
  assert.throws(() => matchAmount({ strategy: 'flat', activeId: ACT, binsLeft: 1, binsRight: 1, binStep: STEP, amountX: 1n }), RangeError);
  assert.throws(() => matchAmount({ strategy: 'spot', activeId: ACT, binsLeft: 1, binsRight: 1, binStep: STEP }), TypeError);
  assert.throws(() => matchAmount({ strategy: 'spot', activeId: ACT, binsLeft: 1, binsRight: 1, binStep: STEP, amountX: 1n, amountY: 1n }), TypeError);
});
