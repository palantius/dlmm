// What the bot remembers: per user the chat to write to, their slippage, whether range alerts are on and the last
// in-range state of each position, and the bin range of each pool they added liquidity to from the bot (so a position
// is still found after the price runs far away from it), and the agent's record (/agent, agent.mjs): the rules, the mode
// (Ask me or Auto), whether it is on, lastActionAt per pool, when each pool was last asked about, and Auto's failures in
// a row with the time it may try again. One JSON file on the data volume, written whole and renamed into place. No
// keys are kept here (see wallets.mjs).
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const DIR = process.env.DATA_DIR || './data';
const FILE = join(DIR, 'users.json');
let users = {};
let metaVals = {};
try { const d = JSON.parse(readFileSync(FILE, 'utf8')); users = d.users || {}; metaVals = d.meta || {}; } catch { users = {}; metaVals = {}; }
let timer = null;

function flush() {
  timer = null;
  mkdirSync(DIR, { recursive: true });
  writeFileSync(FILE + '.tmp', JSON.stringify({ users, meta: metaVals }));
  renameSync(FILE + '.tmp', FILE);
}
const save = () => { if (!timer) timer = setTimeout(flush, 500); };
export const saveNow = () => { if (timer) clearTimeout(timer); flush(); };

export function user(id) { return users[id] || null; }
export function upsert(id, patch) {
  users[id] = { created: new Date().toISOString(), ...(users[id] || {}), ...patch };
  save();
  return users[id];
}
export const count = () => Object.keys(users).length;
/** [id, record] for every user whose record passes `fn` */
export const where = (fn) => Object.entries(users).filter(([, u]) => fn(u));
/** a bot-wide value: meta(k) reads, meta(k, v) writes (null deletes) */
export function meta(k, v) {
  if (v === undefined) return metaVals[k] ?? null;
  if (v === null) delete metaVals[k]; else metaVals[k] = v;
  save();
  return v;
}
