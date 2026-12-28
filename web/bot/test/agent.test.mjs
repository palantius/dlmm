// The bot's agent (agent.mjs) with mocks: rules, modes, the min interval, the cap, Ask me pacing, the failure backoff
// and the switch back to Ask me. No chain, no Telegram: a pass's reads, plans, sends and messages are mocked; the plans
// themselves are js/dlmm/agent.js planRebalance on made-up bins.
//   node --test bot/test/agent.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import * as AG from '../agent.mjs';

const WETH = '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73';
const USDG = '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168';
const PAIR = '0x99ad75d2fdaf8bb2dd032ed15f928c634ddb87a3'; // ETH/USDG, bin step 10
const OTHER = '0x7A711CBF0a24cb559DBf1F720855c5a238726b3e'; // a pool the rules do not list
const E = 10n ** 18n;
const ACTIVE = 8368257;

const rules = (over = {}) => ({ on: true, mode: 'ask', pools: [{ pair: PAIR, maxX: String(3n * E / 100n), maxY: '50000000' }], strategy: 'spot', bins: 5, interval: 3600, ...over });
const poolView = (activeId) => ({ pair: PAIR, x: { a: WETH, s: 'WETH', d: 18 }, y: { a: USDG, s: 'USDG', d: 6 }, binStep: 10, activeId });
// a position of 0.01 ETH in each of 5 bins above `lo` (all token X: the active bin is below them)
const binsAt = (lo, eachX = E / 100n) => Array.from({ length: 5 }, (_, i) => ({ id: lo + i, balance: 1000n + BigInt(i), amountX: eachX, amountY: 0n }));
const outOfRange = () => ({ p: poolView(ACTIVE), bins: binsAt(ACTIVE + 10) });
const inRange = () => ({ p: poolView(ACTIVE), bins: binsAt(ACTIVE - 2) });

/** a fake store and deps for tick(); every call is recorded */
function harness(record, { view = outOfRange, act } = {}) {
  const db = { u1: { chat: 1, agent: record } };
  const calls = { read: [], ask: [], act: [], done: [], failed: [], blocked: [] };
  let now = 1_800_000_000_000;
  const deps = {
    user: (id) => db[id],
    save: (id, a) => { db[id] = { ...db[id], agent: a }; },
    read: async (id, pair) => { calls.read.push(pair); return typeof view === 'function' ? view(pair) : view; },
    ask: async (id, plan, p) => { calls.ask.push(plan); },
    act: async (id, plan, p) => { calls.act.push(plan); if (act) return act(plan); return { ok: true }; },
    done: async (id, r, plan) => { calls.done.push(plan); },
    failed: async (id, e, plan, p, f) => { calls.failed.push(f); },
    blocked: async (id, e) => { calls.blocked.push(e.message); },
    nowMs: () => now,
    backoffMs: 300_000,
  };
  return { db, calls, deps, agent: () => AG.agentOf(db.u1), advance: (ms) => { now += ms; }, nowSec: () => Math.floor(now / 1000) };
}

test('rules: the bot record becomes js/dlmm/agent.js rules, and bad ones are refused', () => {
  const r = AG.checkRules(AG.agentOf({ agent: rules() }));
  assert.equal(r.pools.length, 1);
  assert.deepEqual({ ...r.pools[0] }, { pair: PAIR.toLowerCase(), strategy: 'spot', binsLeft: 5, binsRight: 5, maxAmountX: '30000000000000000', maxAmountY: '50000000', trigger: 0, minIntervalSec: 3600, slippageBps: 50, idSlippage: 5 });
  assert.throws(() => AG.checkRules(AG.agentOf({ agent: rules({ strategy: null }) })), /not complete/);
  assert.throws(() => AG.checkRules(AG.agentOf({ agent: rules({ pools: [] }) })), /not complete/);
  assert.throws(() => AG.checkRules(AG.agentOf({ agent: rules({ pools: [{ pair: PAIR, maxX: '0', maxY: '0' }] }) })), /budget/);
  assert.throws(() => AG.checkRules(AG.agentOf({ agent: rules({ bins: 101 }) })), /not complete/);
  assert.throws(() => AG.checkRules(AG.agentOf({ agent: rules({ interval: 59 }) })), /not complete/);
  assert.equal(AG.hasRules(AG.agentOf({ agent: rules() })), true);
  assert.equal(AG.hasRules(AG.agentOf({ agent: rules({ pools: [{ pair: PAIR, maxX: null, maxY: null }] }) })), false);
  assert.equal(AG.hasRules(AG.agentOf(null)), false);
});

test('rules: width, interval and the pool list', () => {
  assert.equal(AG.parseWidth('0'), 0);
  assert.equal(AG.parseWidth(' 100 '), 100);
  for (const bad of ['101', '-1', '5.5', 'ten', '']) assert.throws(() => AG.parseWidth(bad), /0 to 100/);
  assert.equal(AG.parseInterval('60s'), 60);
  assert.equal(AG.parseInterval('90s'), 90);
  assert.equal(AG.parseInterval('30m'), 1800);
  assert.equal(AG.parseInterval('10'), 600, 'a bare number is minutes');
  assert.equal(AG.parseInterval('2h'), 7200);
  assert.equal(AG.parseInterval('1 hour'), 3600);
  assert.equal(AG.parseInterval('1d'), 86400);
  assert.throws(() => AG.parseInterval('59s'), /at least 60 seconds/);
  assert.throws(() => AG.parseInterval('31d'), /at most 30 days/);
  assert.throws(() => AG.parseInterval('soon'), /like 90s/);
  assert.equal(AG.intervalText(3600), '1 hour');
  assert.equal(AG.intervalText(600), '10 minutes');
  assert.equal(AG.intervalText(90), '90 seconds');
  assert.equal(AG.DEFAULT_INTERVAL, 3600);
  assert.equal(AG.agentOf({ agent: {} }).interval, 3600, 'the default min interval is one hour');
  let pools = AG.togglePool([], PAIR);
  assert.deepEqual(pools, [{ pair: PAIR, maxX: null, maxY: null }]);
  assert.deepEqual(AG.togglePool(pools, PAIR.toLowerCase()), [], 'a second tap drops it');
  pools = [];
  for (let i = 0; i < 20; i++) pools = AG.togglePool(pools, '0x' + String(i + 1).padStart(40, '0'));
  assert.throws(() => AG.togglePool(pools, OTHER), /up to 20 pools/);
});

test('caps: max amounts and deposits above the prelim cap, or that cannot be priced, are refused', () => {
  const cap = E;
  assert.equal(AG.capProblem({ known: E, unknown: [] }, cap), null, 'exactly the cap fits');
  assert.deepEqual(AG.capProblem({ known: E + 1n, unknown: [] }, cap), { over: E + 1n });
  assert.deepEqual(AG.capProblem({ known: 1n, unknown: ['XYZ'] }, cap), { unknown: ['XYZ'] }, 'stricter than a deposit by hand: an unpriced side is refused');
});

test('modes: Ask me by default, Auto only through the opt-in, off goes back to Ask me', () => {
  const a = AG.agentOf({ agent: rules({ on: false, mode: undefined }) });
  assert.equal(a.mode, 'ask');
  assert.throws(() => AG.withMode(a, 'auto'), /opt-in/);
  const auto = AG.withMode(a, 'auto', { optIn: true });
  assert.equal(auto.mode, 'auto');
  assert.equal(auto.on, true);
  const off = AG.turnedOff({ ...auto, fails: 2, retryAt: 99 });
  assert.deepEqual([off.on, off.mode, off.fails, off.retryAt], [false, 'ask', 0, 0]);
  const on = AG.turnedOn(off);
  assert.deepEqual([on.on, on.mode], [true, 'ask'], 'turning it on again does not bring Auto back');
  assert.throws(() => AG.turnedOn(AG.agentOf({ agent: { pools: [] } })), /not complete/);
  assert.throws(() => AG.withMode(a, 'yolo'), /Ask me or Auto/);
  assert.equal(AG.agentOf({ agent: { mode: 'something' } }).mode, 'ask', 'anything but auto reads as Ask me');
});

test('plans: out of range is a replace that adds back at most the max amounts; in range holds; other pools hold', () => {
  const a = AG.agentOf({ agent: rules() });
  const plan = AG.planFor(a, outOfRange(), 1_800_000_000);
  assert.equal(plan.action, 'replace');
  assert.equal(plan.remove.expectedX, 5n * E / 100n);
  assert.equal(plan.add.amountX, 3n * E / 100n, 'adds back 0.03 ETH, the max, not the 0.05 ETH that comes out');
  assert.equal(plan.add.amountY, 0n);
  assert.equal(plan.rule.binsLeft, 5);
  assert.equal(AG.planFor(a, inRange(), 1_800_000_000).action, 'hold');
  const other = { ...outOfRange(), p: { ...poolView(ACTIVE), pair: OTHER } };
  const h = AG.planFor(a, other, 1_800_000_000);
  assert.equal(h.action, 'hold');
  assert.match(h.reason, /not in the rules/);
  const waiting = AG.planFor({ ...a, last: { [PAIR.toLowerCase()]: 1_800_000_000 - 100 } }, outOfRange(), 1_800_000_000);
  assert.equal(waiting.action, 'hold', 'inside the min interval');
  assert.equal(waiting.nextActionAt, 1_800_000_000 - 100 + 3600);
  const place = AG.planFor(a, { p: poolView(ACTIVE), bins: [], balances: { x: E, y: 10n ** 9n } }, 1_800_000_000);
  assert.equal(place.action, 'place');
  assert.deepEqual([place.add.amountX, place.add.amountY], [3n * E / 100n, 50_000_000n], 'a place takes the max amounts, not the wallet');
  const poor = AG.planFor(a, { p: poolView(ACTIVE), bins: [], balances: { x: E / 100n, y: 0n } }, 1_800_000_000);
  assert.deepEqual([poor.add.amountX, poor.add.amountY], [E / 100n, 0n], 'and never more than the wallet holds');
});

test('watcher, Ask me: one plan per pool per interval, nothing signed', async () => {
  const h = harness(rules());
  let r = await AG.tick('u1', h.deps);
  assert.deepEqual(r.results.map((x) => x.action), ['ask']);
  assert.equal(h.calls.ask.length, 1);
  assert.equal(h.calls.ask[0].action, 'replace');
  assert.equal(h.calls.act.length, 0, 'Ask me never signs on its own');
  assert.equal(h.agent().asked[PAIR.toLowerCase()], h.nowSec());
  h.advance(600e3);
  r = await AG.tick('u1', h.deps);
  assert.deepEqual(r.results.map((x) => x.action), ['waiting']);
  assert.equal(h.calls.read.length, 1, 'a pool that cannot be asked about again yet is not even read');
  h.advance(3000e3);
  await AG.tick('u1', h.deps);
  assert.equal(h.calls.ask.length, 2, 'asked again once the interval has passed');
});

test('watcher: the min interval blocks a second action, and the pool is not read meanwhile', async () => {
  const h = harness(rules({ mode: 'auto', interval: 60 }));
  let r = await AG.tick('u1', h.deps);
  assert.deepEqual(r.results.map((x) => [x.action, x.sent]), [['replace', true]]);
  assert.equal(h.calls.act.length, 1);
  assert.equal(h.agent().last[PAIR.toLowerCase()], h.nowSec(), 'lastActionAt is stored');
  h.advance(30e3);
  r = await AG.tick('u1', h.deps);
  assert.equal(h.calls.act.length, 1, 'still out of range 30 s later, but within the 60 s interval: no second action');
  assert.equal(r.results[0].reason, 'min interval');
  assert.equal(h.calls.read.length, 1);
  h.advance(31e3);
  await AG.tick('u1', h.deps);
  assert.equal(h.calls.act.length, 2, 'after the interval it acts again');
});

test('watcher: never outside the rules', async () => {
  const h = harness(rules({ mode: 'auto' }), { view: () => ({ ...outOfRange(), p: { ...poolView(ACTIVE), pair: OTHER } }) });
  const r = await AG.tick('u1', h.deps);
  assert.deepEqual(h.calls.read, [PAIR], 'only the pools in the rules are read');
  assert.equal(h.calls.act.length, 0, 'a view of another pool is ignored');
  assert.deepEqual(r.results, []);
  const h2 = harness(rules({ mode: 'auto', on: false }));
  assert.equal((await AG.tick('u1', h2.deps)).state, 'off');
  assert.equal(h2.calls.read.length, 0, 'off reads nothing');
  const h3 = harness(rules({ mode: 'auto', strategy: null }));
  assert.equal((await AG.tick('u1', h3.deps)).state, 'invalid');
  assert.equal(h3.calls.act.length, 0, 'incomplete rules never act');
});

test('watcher: in range, nothing happens', async () => {
  const h = harness(rules({ mode: 'auto' }), { view: inRange });
  const r = await AG.tick('u1', h.deps);
  assert.equal(r.results[0].action, 'hold');
  assert.equal(h.calls.act.length + h.calls.ask.length, 0);
});

test('watcher: the cap blocks an action without counting as a failure, and says so once per interval', async () => {
  const h = harness(rules({ mode: 'auto' }), { act: () => { throw Object.assign(new Error('over the cap'), { blocked: true }); } });
  await AG.tick('u1', h.deps);
  await AG.tick('u1', h.deps);
  assert.equal(h.calls.act.length, 2);
  assert.deepEqual(h.calls.blocked, ['over the cap'], 'one notice, not one per pass');
  assert.equal(h.agent().fails, 0);
  assert.equal(h.agent().mode, 'auto');
  assert.equal(h.agent().last[PAIR.toLowerCase()], undefined, 'nothing was done, so no lastActionAt');
});

test('watcher: failures back off, and the third in a row goes back to Ask me', async () => {
  let n = 0;
  const h = harness(rules({ mode: 'auto' }), { act: () => { n++; throw new Error('reverted'); } });
  let r = await AG.tick('u1', h.deps);
  assert.deepEqual(r.results.map((x) => [x.action, x.fails]), [['failed', 1]]);
  assert.equal(h.agent().fails, 1);
  assert.equal(h.agent().retryAt, h.deps.nowMs() + 300_000, 'first wait: the base backoff');
  assert.equal(h.calls.failed[0].switched, false);
  // no retry storm: passes inside the backoff do nothing at all
  for (let i = 0; i < 5; i++) { h.advance(30e3); assert.equal((await AG.tick('u1', h.deps)).state, 'backoff'); }
  assert.equal(n, 1);
  assert.equal(h.calls.read.length, 1);
  h.advance(150e3);
  r = await AG.tick('u1', h.deps);
  assert.equal(n, 2);
  assert.equal(h.agent().fails, 2);
  assert.equal(h.agent().retryAt, h.deps.nowMs() + 600_000, 'second wait: twice as long');
  h.advance(599e3);
  assert.equal((await AG.tick('u1', h.deps)).state, 'backoff');
  h.advance(1e3);
  r = await AG.tick('u1', h.deps);
  assert.equal(n, 3);
  assert.equal(r.results[0].switched, true);
  assert.equal(h.calls.failed.at(-1).switched, true, 'the user is told');
  assert.deepEqual([h.agent().mode, h.agent().on, h.agent().fails, h.agent().retryAt], ['ask', true, 0, 0], 'back to Ask me, still on');
  h.advance(1e3);
  await AG.tick('u1', h.deps);
  assert.equal(n, 3, 'Ask me does not sign');
  assert.equal(h.calls.ask.length, 1, 'it sends the plan instead');
});

test('watcher: a success resets the failure count', async () => {
  let fail = true;
  const h = harness(rules({ mode: 'auto', interval: 60 }), { act: () => { if (fail) throw new Error('timeout'); return {}; } });
  await AG.tick('u1', h.deps);
  assert.equal(h.agent().fails, 1);
  fail = false;
  h.advance(300e3);
  await AG.tick('u1', h.deps);
  assert.deepEqual([h.agent().fails, h.agent().retryAt], [0, 0]);
  assert.equal(h.calls.done.length, 1);
});

test('watcher: one failure stops the pass (no storm across pools)', async () => {
  const P2 = '0x1B57F217B9C8aa53C5E723D51bEe56fdA370f664';
  const rec = rules({ mode: 'auto', pools: [{ pair: PAIR, maxX: String(E / 100n), maxY: '1000000' }, { pair: P2, maxX: String(E / 100n), maxY: '1000000' }] });
  const h = harness(rec, { view: (pair) => ({ ...outOfRange(), p: { ...poolView(ACTIVE), pair } }), act: () => { throw new Error('nope'); } });
  await AG.tick('u1', h.deps);
  assert.equal(h.calls.act.length, 1);
  assert.deepEqual(h.calls.read, [PAIR]);
});

test('backoff grows and is capped', () => {
  assert.equal(AG.backoffMs(1, 300e3), 300e3);
  assert.equal(AG.backoffMs(2, 300e3), 600e3);
  assert.equal(AG.backoffMs(20, 300e3), AG.MAX_BACKOFF_MS);
  const f = AG.afterFailure(AG.agentOf({ agent: rules({ mode: 'auto', fails: 2 }) }), 0, 300e3);
  assert.equal(f.switched, true);
  assert.equal(f.agent.mode, 'ask');
});
