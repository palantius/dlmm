// Agentic DLMM in the bot (/agent): the user's rules, the mode, and one watcher pass. The decision itself is
// js/dlmm/agent.js (normalizeRules, planRebalance, buildTransactions), the same code api/mcp.js and the reference agent
// in agent/ run; nothing of it is rewritten here. bot.mjs draws the screens, reads the chain and signs; this file keeps
// what the agent may do and when, so it can be tested with mocks (test/agent.test.mjs).
//
// A user's record in the store (store.mjs, users.json) keeps under `agent`:
//   on        the watcher looks at this user's pools
//   mode      'ask' (the default: a plan with Confirm and Skip) or 'auto' (the bot signs without asking each time,
//             only after the opt-in screen); turning the agent off always goes back to 'ask'
//   pools     [{ pair, maxX, maxY }]: the allowlist, up to 20, with the most of each token the agent may add (raw units)
//   strategy, bins, interval   the shape, the bins each side of the price (0 to 100) and the min interval in seconds
//   last      { pair: unix seconds } of the last place or replace in each pool (lastActionAt)
//   asked     { pair: unix seconds } of the last plan or notice sent for a pool, so a pool is asked about at most once
//             per min interval
//   fails, retryAt   Auto's failures in a row and the time (ms) before which it does not try again
import { normalizeRules, planRebalance, MAX_POOLS, MAX_BINS_PER_SIDE, RULE_DEFAULTS } from '../js/dlmm/agent.js';

export { MAX_POOLS, MAX_BINS_PER_SIDE };
export const WIDTHS = Object.freeze([5, 10, 20]);
export const INTERVALS = Object.freeze([600, 3600, 4 * 3600, 86400]);
export const MIN_INTERVAL = 60;
export const MAX_INTERVAL = 30 * 86400;
export const DEFAULT_INTERVAL = RULE_DEFAULTS.minIntervalSec; // one hour
export const MAX_FAILS = 3;
export const MAX_BACKOFF_MS = 6 * 3600e3;

const plain = (message) => Object.assign(new Error(message), { plain: true });
export const pairKey = (a) => String(a || '').toLowerCase();

/** the stored record with its defaults filled in (a fresh copy) */
export function agentOf(u) {
  const a = u?.agent || {};
  return {
    on: !!a.on,
    mode: a.mode === 'auto' ? 'auto' : 'ask',
    pools: Array.isArray(a.pools) ? a.pools.map((p) => ({ pair: p.pair, maxX: p.maxX ?? null, maxY: p.maxY ?? null })) : [],
    strategy: a.strategy ?? null,
    bins: Number.isInteger(a.bins) ? a.bins : null,
    interval: Number.isInteger(a.interval) ? a.interval : DEFAULT_INTERVAL,
    last: { ...(a.last || {}) },
    asked: { ...(a.asked || {}) },
    fails: Number(a.fails) || 0,
    retryAt: Number(a.retryAt) || 0,
  };
}
/** does the record hold a full set of rules (pools with max amounts, shape, width, interval)? */
export const hasRules = (a) => a.pools.length > 0 && a.pools.every((p) => p.maxX !== null && p.maxY !== null) && !!a.strategy && a.bins !== null && !!a.interval;

/** the rules js/dlmm/agent.js takes: one shape, width and interval for every pool, max amounts per pool */
export function rulesOf(a) {
  return {
    defaults: { strategy: a.strategy, binsLeft: a.bins, binsRight: a.bins, trigger: 0, minIntervalSec: a.interval },
    pools: a.pools.map((p) => ({ pair: p.pair, maxAmountX: p.maxX ?? '0', maxAmountY: p.maxY ?? '0' })),
  };
}
/** normalizeRules() of the record: throws a plain error (the first problem found) when they are not valid */
export function checkRules(a) {
  try { return normalizeRules(rulesOf(a)); } catch (e) {
    throw plain(`These rules are not complete yet: ${String(e.errors?.[0] || e.message).replace(/^pools\[\d+\]: /, '')}.`);
  }
}

/** "10" (minutes), "90s", "30m", "2h", "1d", "1 hour" -> seconds, MIN_INTERVAL to MAX_INTERVAL */
export function parseInterval(s) {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(s|sec|secs|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?|d|days?)?\s*$/i.exec(String(s || ''));
  if (!m) throw plain('Type an interval like 90s, 30m, 2h or 1d.');
  const unit = (m[2] || 'm').toLowerCase()[0];
  const sec = Math.round(Number(m[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[unit]);
  if (sec < MIN_INTERVAL) throw plain('The min interval is at least 60 seconds.');
  if (sec > MAX_INTERVAL) throw plain('The min interval is at most 30 days.');
  return sec;
}
/** bins each side of the price: a whole number from 0 to 100 */
export function parseWidth(s) {
  const t = String(s ?? '').trim();
  const n = /^\d+$/.test(t) ? Number(t) : NaN;
  if (!Number.isInteger(n) || n < 0 || n > MAX_BINS_PER_SIDE) throw plain(`Bins on each side go from 0 to ${MAX_BINS_PER_SIDE}.`);
  return n;
}
export function intervalText(sec) {
  if (sec % 86400 === 0) { const n = sec / 86400; return `${n} day${n === 1 ? '' : 's'}`; }
  if (sec % 3600 === 0) { const n = sec / 3600; return `${n} hour${n === 1 ? '' : 's'}`; }
  if (sec % 60 === 0) { const n = sec / 60; return `${n} minute${n === 1 ? '' : 's'}`; }
  return `${sec} seconds`;
}

/* ------------------------------------------------------------------ the pool list */
/** add a pool to the allowlist (no max amounts yet), or take it out; at most MAX_POOLS */
export function togglePool(pools, pair) {
  const k = pairKey(pair);
  if (pools.some((p) => pairKey(p.pair) === k)) return pools.filter((p) => pairKey(p.pair) !== k);
  if (pools.length >= MAX_POOLS) throw plain(`The agent takes up to ${MAX_POOLS} pools.`);
  return [...pools, { pair, maxX: null, maxY: null }];
}
/**
 * The safety cap against max amounts or a deposit: v is bot.mjs depositValue() ({ known: wei, unknown: [symbols] }).
 * The agent is stricter than a deposit by hand: a side no Palantius pool prices in ETH cannot be checked, so it is refused.
 * -> null when it fits, else { over: wei } or { unknown: [symbols] }
 */
export function capProblem(v, maxWei) {
  if (v.unknown?.length) return { unknown: v.unknown };
  if (v.known > maxWei) return { over: v.known };
  return null;
}

/* ------------------------------------------------------------------ modes */
/** on, with the rules checked; the mode stays what it was (after /agent off that is Ask me) */
export function turnedOn(a) { checkRules(a); return { ...a, on: true, fails: 0, retryAt: 0 }; }
/** off, and back to Ask me: Auto needs its opt-in again */
export const turnedOff = (a) => ({ ...a, on: false, mode: 'ask', fails: 0, retryAt: 0 });
/** a mode: 'auto' only with optIn (the user pressed the button on the opt-in screen); either mode turns the agent on */
export function withMode(a, mode, { optIn = false } = {}) {
  if (mode !== 'ask' && mode !== 'auto') throw plain('The mode is Ask me or Auto.');
  if (mode === 'auto' && !optIn) throw plain('Auto needs the opt-in first: /agent auto.');
  checkRules(a);
  return { ...a, on: true, mode, fails: 0, retryAt: 0 };
}

/* ------------------------------------------------------------------ pacing */
/** may the watcher send a plan or a notice for this pool now? at most once per min interval */
export const mayAsk = (a, pair, nowSec) => { const t = a.asked[pairKey(pair)]; return t === undefined || nowSec - t >= a.interval; };
export const backoffMs = (fails, baseMs) => Math.min(MAX_BACKOFF_MS, baseMs * 2 ** Math.max(0, fails - 1));
/** after a place or replace that landed */
export const afterSuccess = (a, pair, nowSec) => ({ ...a, last: { ...a.last, [pairKey(pair)]: nowSec }, fails: 0, retryAt: 0 });
/** after an Auto action that failed: wait longer each time; the third in a row goes back to Ask me */
export function afterFailure(a, nowMs, baseMs) {
  const fails = a.fails + 1;
  if (fails >= MAX_FAILS) return { agent: { ...a, mode: 'ask', fails: 0, retryAt: 0 }, fails, switched: true, waitMs: 0 };
  const waitMs = backoffMs(fails, baseMs);
  return { agent: { ...a, fails, retryAt: nowMs + waitMs }, fails, switched: false, waitMs };
}

/** the bot's pool view (chain.mjs pairView) as planRebalance and buildTransactions take a pool */
export const lensPool = (p) => ({
  pair: p.pair, binStep: p.binStep, activeId: p.activeId,
  tokenX: { token: p.x.a, decimals: p.x.d, symbol: p.x.s }, tokenY: { token: p.y.a, decimals: p.y.d, symbol: p.y.s },
});
/** planRebalance for one pool under the record's rules */
export function planFor(a, { p, bins, balances }, nowSec) {
  return planRebalance({ pool: lensPool(p), bins, rules: rulesOf(a), now: nowSec, lastActionAt: a.last[pairKey(p.pair)], balances });
}

/**
 * One watcher pass for one user, pool by pool in the order of the rules. deps:
 *   user(id) -> the store record          save(id, agent) writes the agent record
 *   read(id, pair) -> { p, bins, balances? }: the pool and the user's bins in it, read fresh (balances when there are
 *                         no bins, for a place); throws when a read fails
 *   ask(id, plan, p)      Ask me: send the plan with Confirm and Skip
 *   act(id, plan, p)      Auto: sign and send; resolves with a result, throws on failure, or with err.blocked when it
 *                         stopped before sending anything for a reason that is not a failure (the safety cap)
 *   done(id, result, plan, p), failed(id, err, plan, p, { fails, switched, waitMs }), blocked(id, err, plan, p)
 *   nowMs()               the clock          backoffMs   the first wait after a failure
 * A pool is not even read while its min interval runs (no plan can act then), nor in Ask me while its last plan or
 * notice is younger than the interval: the RPC sees only the reads that can lead somewhere.
 * -> { state: 'off' | 'backoff' | 'invalid' | 'checked', results }
 */
export async function tick(id, deps) {
  let a = agentOf(deps.user(id));
  if (!a.on) return { state: 'off', results: [] };
  if (a.mode === 'auto' && a.retryAt > deps.nowMs()) return { state: 'backoff', until: a.retryAt, results: [] };
  try { checkRules(a); } catch (e) { return { state: 'invalid', error: e.message, results: [] }; }
  const results = [];
  for (const pair of a.pools.map((p) => p.pair)) {
    a = agentOf(deps.user(id));
    if (!a.on) break;
    const key = pairKey(pair);
    if (!a.pools.some((p) => pairKey(p.pair) === key)) continue;
    let sec = Math.floor(deps.nowMs() / 1000);
    if (a.last[key] !== undefined && sec < a.last[key] + a.interval) { results.push({ pair: key, action: 'hold', reason: 'min interval', nextActionAt: a.last[key] + a.interval }); continue; }
    if (a.mode === 'ask' && !mayAsk(a, key, sec)) { results.push({ pair: key, action: 'waiting' }); continue; }
    const v = await deps.read(id, pair);
    if (pairKey(v.p.pair) !== key) continue; // never outside the rules
    sec = Math.floor(deps.nowMs() / 1000);
    const plan = planFor(a, v, sec);
    if (plan.action === 'hold') { results.push({ pair: key, action: 'hold', reason: plan.reason, nextActionAt: plan.nextActionAt }); continue; }
    if (a.mode === 'ask') {
      deps.save(id, { ...a, asked: { ...a.asked, [key]: sec } });
      await deps.ask(id, plan, v.p);
      results.push({ pair: key, action: 'ask', plan: plan.action });
      continue;
    }
    let r;
    try {
      r = await deps.act(id, plan, v.p);
    } catch (e) {
      a = agentOf(deps.user(id));
      if (e?.blocked) {
        if (mayAsk(a, key, sec)) { deps.save(id, { ...a, asked: { ...a.asked, [key]: sec } }); await deps.blocked(id, e, plan, v.p); }
        results.push({ pair: key, action: 'blocked', plan: plan.action });
        continue;
      }
      const f = afterFailure(a, deps.nowMs(), deps.backoffMs);
      deps.save(id, f.agent);
      await deps.failed(id, e, plan, v.p, f);
      results.push({ pair: key, action: 'failed', plan: plan.action, fails: f.fails, switched: f.switched });
      break; // no retry storm: the next try waits for the backoff
    }
    deps.save(id, afterSuccess(agentOf(deps.user(id)), key, Math.floor(deps.nowMs() / 1000)));
    results.push({ pair: key, action: plan.action, sent: true });
    await deps.done(id, r, plan, v.p);
  }
  return { state: 'checked', results };
}
