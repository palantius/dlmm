// node --test js/dlmm/test/
// Agentic DLMM's pure core (js/dlmm/agent.js): rules, range status, the hold / place / replace decision and the unsigned
// transactions, checked against what js/pool.js sends (same calldata, deadlines and minimum amounts).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeRules, ruleFor, rangeStatus, planRebalance, buildTransactions, userBinAmounts, formatUnits, RulesError,
  CHAIN_ID, DEADLINE_SEC, MAX_BINS_PER_SIDE,
} from '../agent.js';
import { encodeCall, decodeCall, liquidityParameters, withSlippage, fn } from '../calls.js';
import { validateDistribution } from '../strategy.js';

const WETH = '0x0bd7d308f8e1639fab988df18a8011f41eacad73';
const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168';
const TSLA = '0x322f0929c4625ed5bad873c95208d54e1c003b2d';
const ROUTER = '0x029fd0a3b8982365a789629f72315e1adfd1ade6';
const PAIR = '0x99ad75d2fdaf8bb2dd032ed15f928c634ddb87a3';
const PAIR2 = '0x57a2b3691a1739d9bdc24675c21ff7e06641684c';
const OWNER = '0xb51dbdbed110c347515bd52a5237b385802d2c45';
const ACTIVE = 8368257;
const NOW = 1_800_000_000;
const E18 = 10n ** 18n;

const pool = (activeId = ACTIVE) => ({
  pair: PAIR, binStep: 10, activeId,
  tokenX: { token: WETH, decimals: 18, symbol: 'WETH' },
  tokenY: { token: USDG, decimals: 6, symbol: 'USDG' },
});
const tsla = (activeId = 8377713) => ({
  pair: PAIR2, binStep: 20, activeId,
  tokenX: { token: TSLA, decimals: 18, symbol: 'TSLA' },
  tokenY: { token: USDG, decimals: 6, symbol: 'USDG' },
});
const RULES = {
  defaults: { strategy: 'curve', binsLeft: 5, binsRight: 5, minIntervalSec: 600 },
  pools: [{ pair: PAIR, maxAmountX: '100000000000000000', maxAmountY: '200000000' }],
};
// a position over ACTIVE-5 .. ACTIVE+5: Y below, both in the active bin, X above
function position(lo = ACTIVE - 5, hi = ACTIVE + 5, active = ACTIVE) {
  const out = [];
  for (let id = lo; id <= hi; id++) out.push({ id, balance: 10n ** 20n + BigInt(id - lo), amountX: id >= active ? 5n * 10n ** 15n : 0n, amountY: id <= active ? 10_000_000n : 0n });
  return out;
}

test('normalizeRules: defaults, per-pool overrides, string entries, aliases, idempotent', () => {
  const r = normalizeRules({
    defaults: { strategy: 'Bid-Ask', binsLeft: 10, binsRight: '12', maxAmountY: '5000000' },
    pools: [PAIR.toUpperCase().replace('0X', '0x'), { pair: PAIR2, strategy: 'spot', binsLeft: 0, maxAmountX: '1', maxAmountY: '0', trigger: 3, minIntervalSec: 120, slippageBps: 100, idSlippage: 2 }],
  });
  assert.deepEqual(r.pools[0], { pair: PAIR, strategy: 'bidask', binsLeft: 10, binsRight: 12, maxAmountX: '0', maxAmountY: '5000000', trigger: 0, minIntervalSec: 3600, slippageBps: 50, idSlippage: 5 });
  assert.deepEqual(r.pools[1], { pair: PAIR2, strategy: 'spot', binsLeft: 0, binsRight: 12, maxAmountX: '1', maxAmountY: '0', trigger: 3, minIntervalSec: 120, slippageBps: 100, idSlippage: 2 });
  assert.deepEqual(normalizeRules(r), r, 'idempotent');
  assert.deepEqual(normalizeRules(JSON.parse(JSON.stringify(r))), r, 'survives JSON');
  assert.equal(ruleFor(r, PAIR2.toUpperCase().replace('0X', '0x')).strategy, 'spot');
  assert.equal(ruleFor(r, '0x' + '1'.repeat(40)), null);
});

test('normalizeRules: every problem is reported, in plain words', () => {
  const bad = (rules, ...want) => {
    let err;
    try { normalizeRules(rules); } catch (e) { err = e; }
    assert.ok(err instanceof RulesError, `expected a RulesError for ${JSON.stringify(rules)}`);
    for (const w of want) assert.ok(err.errors.some((m) => m.includes(w)), `"${w}" in ${JSON.stringify(err.errors)}`);
    return err;
  };
  bad(null, 'rules must be a JSON object');
  bad({}, 'pools is required');
  bad({ pools: [] }, 'pools is required');
  bad({ pools: ['0x1234'] }, 'pools[0]: pair must be a pair address');
  const e = bad({ pool: [], pools: [{ pair: PAIR, strategy: 'wide', binsLeft: 101, binsRight: -1, maxAmountX: 5, typo: 1 }] },
    'unknown key "pool"', 'strategy must be spot, curve or bidask', 'binsLeft must be a whole number of bins from 0 to 100', 'binsRight must be',
    'maxAmountX must be a raw token amount as a string', 'unknown key "typo"');
  assert.match(e.message, /^the rules are not valid: /);
  bad({ pools: [{ pair: PAIR, binsLeft: 1, binsRight: 1, maxAmountY: '1' }] }, 'strategy is required');
  bad({ pools: [{ pair: PAIR, strategy: 'spot', maxAmountY: '1' }] }, 'binsLeft is required', 'binsRight is required');
  bad({ pools: [{ pair: PAIR, strategy: 'spot', binsLeft: 1, binsRight: 1 }] }, 'set a budget');
  bad({ pools: [{ pair: PAIR, strategy: 'spot', binsLeft: 1, binsRight: 1, maxAmountX: '0', maxAmountY: '0' }] }, 'set a budget');
  bad({ defaults: { strategy: 'spot', binsLeft: 1, binsRight: 1, maxAmountY: '1' }, pools: [PAIR, PAIR] }, 'is listed twice');
  bad({ defaults: { strategy: 'spot', binsLeft: 1, binsRight: 1, maxAmountY: '1', pair: PAIR }, pools: [PAIR] }, 'defaults: unknown key "pair"');
  bad({ defaults: { strategy: 'spot', binsLeft: 1, binsRight: 1, maxAmountY: '1', minIntervalSec: 5, slippageBps: 0, idSlippage: 99, trigger: 1.5 }, pools: [PAIR] },
    'minIntervalSec must be a whole number from 60', 'slippageBps must be a whole number from 1 to 500', 'idSlippage must be a whole number from 0 to 50', 'trigger must be');
  bad({ defaults: { strategy: 'spot', binsLeft: 1, binsRight: 1, maxAmountY: '1' }, pools: Array.from({ length: 21 }, (_, i) => '0x' + String(i).padStart(40, '0')) }, 'at most 20');
  bad({ defaults: { strategy: 'spot', binsLeft: 1, binsRight: 1, maxAmountY: (1n << 128n).toString() }, pools: [PAIR] }, 'maxAmountY must be a raw token amount');
  assert.equal(MAX_BINS_PER_SIDE, 100);
});

test('rangeStatus: in range, below, above, no position; zero balances do not count', () => {
  assert.deepEqual(rangeStatus({ activeId: 100, bins: [] }), { hasPosition: false, activeId: 100, inRange: false, lo: null, hi: null, bins: 0, distance: null, side: null });
  const bins = [{ id: 98, balance: 1n }, { id: 103, balance: 5n }, { id: 120, balance: 0n }];
  assert.deepEqual(rangeStatus({ activeId: 100, bins }), { hasPosition: true, activeId: 100, inRange: true, lo: 98, hi: 103, bins: 2, distance: 0, side: null });
  assert.deepEqual(rangeStatus({ activeId: 95, bins }), { hasPosition: true, activeId: 95, inRange: false, lo: 98, hi: 103, bins: 2, distance: 3, side: 'below' });
  assert.deepEqual(rangeStatus({ activeId: '104', bins }), { hasPosition: true, activeId: 104, inRange: false, lo: 98, hi: 103, bins: 2, distance: 1, side: 'above' });
  assert.equal(rangeStatus({ activeId: 98, bins }).inRange, true, 'the edges are in range');
});

test('userBinAmounts rounds down like PalantiusLens._userBin', () => {
  assert.deepEqual(userBinAmounts({ reserveX: 10n, reserveY: 7n, totalSupply: 3n }, 1n), { amountX: 3n, amountY: 2n });
  assert.deepEqual(userBinAmounts({ reserveX: 10n, reserveY: 7n, totalSupply: 3n }, 3n), { amountX: 10n, amountY: 7n });
  assert.deepEqual(userBinAmounts({ reserveX: 10n, reserveY: 7n, totalSupply: 0n }, 3n), { amountX: 0n, amountY: 0n });
});

test('planRebalance: place when there is no position and a budget, capped by the wallet', () => {
  const p = planRebalance({ pool: pool(), bins: [], rules: RULES, now: NOW });
  assert.equal(p.action, 'place');
  assert.equal(p.add.amountX, 10n ** 17n);
  assert.equal(p.add.amountY, 200_000_000n);
  assert.equal(p.add.distribution.strategy, 'curve');
  assert.equal(p.add.distribution.activeId, ACTIVE);
  assert.equal(p.add.distribution.minId, ACTIVE - 5);
  assert.equal(p.add.distribution.maxId, ACTIVE + 5);
  assert.deepEqual(validateDistribution(p.add.distribution), []);
  assert.equal(p.remove, undefined);
  const capped = planRebalance({ pool: pool(), bins: [], rules: RULES, now: NOW, balances: { x: 3n * 10n ** 16n, y: 0n } });
  assert.equal(capped.action, 'place');
  assert.equal(capped.add.amountX, 3n * 10n ** 16n);
  assert.equal(capped.add.amountY, 0n);
  assert.ok(capped.add.distribution.deltaIds.every((d) => d >= 0), 'X only: at and above the active bin');
  const empty = planRebalance({ pool: pool(), bins: [], rules: RULES, now: NOW, balances: { x: 0n, y: 0n } });
  assert.equal(empty.action, 'hold');
  assert.match(empty.reason, /holds none of the budgeted WETH or USDG/);
  const wait = planRebalance({ pool: pool(), bins: [], rules: RULES, now: NOW, lastActionAt: NOW - 100 });
  assert.equal(wait.action, 'hold');
  assert.equal(wait.nextActionAt, NOW + 500);
  // a budget too small for the whole range goes into fewer bins (strategy.js leaves out the bins that would get nothing)
  const tiny = planRebalance({ pool: pool(), bins: [], rules: { ...RULES, pools: [{ pair: PAIR, maxAmountY: '3' }] }, now: NOW });
  assert.equal(tiny.action, 'place');
  assert.ok(tiny.add.distribution.ids.length <= 3);
});

test('planRebalance: hold in range, inside the trigger, during the interval, outside the allowlist', () => {
  const bins = position();
  const inRange = planRebalance({ pool: pool(), bins, rules: RULES, now: NOW });
  assert.equal(inRange.action, 'hold');
  assert.match(inRange.reason, /^in range/);
  assert.equal(inRange.status.inRange, true);
  const trig = { ...RULES, defaults: { ...RULES.defaults, trigger: 3 } };
  const inside = planRebalance({ pool: pool(ACTIVE + 8), bins, rules: trig, now: NOW });
  assert.equal(inside.action, 'hold');
  assert.match(inside.reason, /out of range by 3 bins \(above the range\), within the trigger of 3/);
  assert.equal(planRebalance({ pool: pool(ACTIVE + 9), bins, rules: trig, now: NOW }).action, 'replace');
  const waiting = planRebalance({ pool: pool(ACTIVE - 9), bins, rules: RULES, now: NOW, lastActionAt: NOW - 599 });
  assert.equal(waiting.action, 'hold');
  assert.equal(waiting.nextActionAt, NOW + 1);
  assert.equal(planRebalance({ pool: pool(ACTIVE - 9), bins, rules: RULES, now: NOW, lastActionAt: NOW - 600 }).action, 'replace');
  const other = planRebalance({ pool: tsla(), bins: [], rules: RULES, now: NOW });
  assert.equal(other.action, 'hold');
  assert.match(other.reason, /not in the rules allowlist/);
});

test('planRebalance: replace removes every bin held and re-adds what comes back, capped by the budget, around the new active bin', () => {
  // the price fell through the range: every bin now holds X only
  const bins = position().map((b) => ({ ...b, amountX: 6n * 10n ** 15n, amountY: 0n }));
  const active = ACTIVE - 9;
  const p = planRebalance({ pool: pool(active), bins, rules: RULES, now: NOW, lastActionAt: NOW - 10_000 });
  assert.equal(p.action, 'replace');
  assert.match(p.reason, /out of range by 4 bins \(below the range, trigger 0\)/);
  assert.deepEqual(p.remove.ids, bins.map((b) => b.id));
  assert.deepEqual(p.remove.amounts, bins.map((b) => b.balance));
  assert.equal(p.remove.expectedX, 66n * 10n ** 15n);
  assert.equal(p.remove.expectedY, 0n);
  assert.equal(p.add.amountX, 66n * 10n ** 15n, 'under the budget: all of it goes back');
  assert.equal(p.add.amountY, 0n);
  assert.equal(p.add.distribution.activeId, active);
  assert.ok(p.add.distribution.ids.includes(active), 'the new range holds the active bin');
  assert.ok(p.add.distribution.ids.every((id) => id >= active && id <= active + 5), 'X only: the active bin and up to binsRight above');
  // the budget caps what goes back; the rest stays in the wallet
  const capped = planRebalance({ pool: pool(active), bins, rules: { ...RULES, pools: [{ pair: PAIR, maxAmountX: '1000000000000000', maxAmountY: '1' }] }, now: NOW });
  assert.equal(capped.add.amountX, 10n ** 15n);
  // a budget of none of the token that comes back: nothing is removed
  const none = planRebalance({ pool: pool(active), bins, rules: { ...RULES, pools: [{ pair: PAIR, maxAmountY: '1000000' }] }, now: NOW });
  assert.equal(none.action, 'hold');
  assert.match(none.reason, /return only WETH, which the budget does not allow/);
  assert.equal(none.remove, undefined);
  // the price rose through the range: Y comes back and goes in below the active bin
  const up = planRebalance({ pool: pool(ACTIVE + 20), bins: position().map((b) => ({ ...b, amountX: 0n, amountY: 7_000_000n })), rules: RULES, now: NOW });
  assert.equal(up.action, 'replace');
  assert.equal(up.status.side, 'above');
  assert.equal(up.add.amountY, 77_000_000n);
  assert.ok(up.add.distribution.ids.every((id) => id <= ACTIVE + 20 && id >= ACTIVE + 15));
});

test('buildTransactions (WETH pair): approve, approveForAll, removeLiquidityNATIVE, addLiquidityNATIVE, exactly as pool.js builds them', () => {
  const bins = position().map((b) => ({ ...b, amountX: 0n, amountY: 7_000_000n }));
  const p = planRebalance({ pool: pool(ACTIVE + 20), bins, rules: RULES, now: NOW });
  const rule = p.rule;
  const txs = buildTransactions({ pool: pool(ACTIVE + 20), owner: OWNER, router: ROUTER, wnative: WETH, remove: p.remove, add: p.add, slippageBps: rule.slippageBps, idSlippage: rule.idSlippage, allowanceX: 0n, allowanceY: 0n, approvedForAll: false, now: NOW + 0.7 });
  assert.equal(txs.length, 4);
  for (const t of txs) {
    assert.equal(t.chainId, CHAIN_ID);
    assert.equal(typeof t.value, 'string');
    assert.ok(t.description.length > 20);
    assert.doesNotMatch(t.description, /[–—]/);
  }
  const deadline = NOW + DEADLINE_SEC;
  // 1. exact approval of USDG for the add (WETH needs none: it goes as ETH)
  assert.equal(txs[0].to, USDG);
  assert.equal(txs[0].data, encodeCall('ERC20', 'approve', [ROUTER, 77_000_000n]));
  // 2. the router may move the shares
  assert.equal(txs[1].to, PAIR);
  assert.equal(txs[1].data, encodeCall('LBPair', 'approveForAll', [ROUTER, true]));
  // 3. removeLiquidityNATIVE(token, binStep, amountTokenMin, amountNATIVEMin, ids, amounts, to, deadline)
  assert.equal(txs[2].to, ROUTER);
  const r = decodeCall(fn('LBRouter', 'removeLiquidityNATIVE'), txs[2].data);
  assert.equal(r[0], USDG);
  assert.equal(r[1], 10);
  assert.equal(r[2], withSlippage(77_000_000n, 50));
  assert.equal(r[3], 0n);
  assert.deepEqual(r[4], bins.map((b) => BigInt(b.id)));
  assert.deepEqual(r[5], bins.map((b) => b.balance));
  assert.equal(r[6], OWNER);
  assert.equal(r[7], BigInt(deadline));
  // 4. addLiquidityNATIVE with the same tuple pool.js builds; no ETH value (Y only)
  const params = liquidityParameters({ tokenX: WETH, tokenY: USDG, binStep: 10, amountX: 0n, amountY: 77_000_000n, distribution: p.add.distribution, to: OWNER, deadline, slippageBps: 50, idSlippage: 5 });
  assert.equal(txs[3].data, encodeCall('LBRouter', 'addLiquidityNATIVE', [params]));
  assert.equal(txs[3].value, '0');
  const a = decodeCall(fn('LBRouter', 'addLiquidityNATIVE'), txs[3].data)[0];
  assert.equal(a.amountYMin, withSlippage(77_000_000n, 50));
  assert.equal(a.to, OWNER);
  assert.equal(a.refundTo, OWNER);
  assert.equal(a.idSlippage, 5n);
  // ETH side: value is the X amount, and allowances / approvals already given are skipped
  const down = planRebalance({ pool: pool(ACTIVE - 9), bins: position().map((b) => ({ ...b, amountX: 6n * 10n ** 15n, amountY: 0n })), rules: RULES, now: NOW });
  const t2 = buildTransactions({ pool: pool(ACTIVE - 9), owner: OWNER, router: ROUTER, wnative: WETH, remove: down.remove, add: down.add, slippageBps: 50, idSlippage: 5, approvedForAll: true, now: NOW });
  assert.deepEqual(t2.map((t) => [t.to, t.data.slice(0, 10)]), [[ROUTER, fn('LBRouter', 'removeLiquidityNATIVE').selector], [ROUTER, fn('LBRouter', 'addLiquidityNATIVE').selector]]);
  assert.equal(t2[1].value, (66n * 10n ** 15n).toString());
  const r2 = decodeCall(fn('LBRouter', 'removeLiquidityNATIVE'), t2[0].data);
  assert.equal(r2[2], 0n, 'no USDG expected');
  assert.equal(r2[3], withSlippage(66n * 10n ** 15n, 50), 'ETH minimum');
});

test('buildTransactions (ERC20 pair): both approvals when short, removeLiquidity, addLiquidity with no value', () => {
  const P = tsla();
  const rules = { defaults: { strategy: 'spot', binsLeft: 3, binsRight: 3, slippageBps: 100 }, pools: [{ pair: PAIR2, maxAmountX: (5n * E18).toString(), maxAmountY: '900000000' }] };
  const place = planRebalance({ pool: P, bins: [], rules, now: NOW });
  const txs = buildTransactions({ pool: P, owner: OWNER, router: ROUTER, wnative: WETH, add: place.add, slippageBps: 100, idSlippage: 5, allowanceX: 0n, allowanceY: 899_999_999n, now: NOW });
  assert.deepEqual(txs.map((t) => t.to), [TSLA, USDG, ROUTER]);
  assert.equal(txs[0].data, encodeCall('ERC20', 'approve', [ROUTER, 5n * E18]));
  assert.equal(txs[2].data.slice(0, 10), fn('LBRouter', 'addLiquidity').selector);
  assert.equal(txs[2].value, '0');
  const enough = buildTransactions({ pool: P, owner: OWNER, router: ROUTER, wnative: WETH, add: place.add, slippageBps: 100, idSlippage: 5, allowanceX: 5n * E18, allowanceY: 900_000_000n, now: NOW });
  assert.equal(enough.length, 1, 'no approval when the allowance covers the amount');
  const bins = [{ id: 8377700, balance: 77n, amountX: 0n, amountY: 1234n }, { id: 8377701, balance: 78n, amountX: 0n, amountY: 999n }];
  const rep = planRebalance({ pool: P, bins, rules, now: NOW });
  assert.equal(rep.action, 'replace');
  const t3 = buildTransactions({ pool: P, owner: OWNER, router: ROUTER, wnative: WETH, remove: rep.remove, add: rep.add, slippageBps: 100, idSlippage: 5, allowanceY: 10n ** 30n, approvedForAll: false, now: NOW });
  assert.deepEqual(t3.map((t) => t.to), [PAIR2, ROUTER, ROUTER]);
  const r = decodeCall(fn('LBRouter', 'removeLiquidity'), t3[1].data);
  assert.deepEqual(r.slice(0, 5), [TSLA, USDG, 20, 0n, withSlippage(2233n, 100)]);
  assert.equal(r[7], OWNER);
  assert.equal(t3[2].data.slice(0, 10), fn('LBRouter', 'addLiquidity').selector);
});

test('formatUnits', () => {
  assert.equal(formatUnits(1234500000000000000n, 18), '1.2345');
  assert.equal(formatUnits(0n, 6), '0');
  assert.equal(formatUnits(5n, 6), '0.000005');
  assert.equal(formatUnits(77_000_000n, 6), '77');
});
