// Palantius on Telegram (@palantius_bot): swap, add and remove liquidity, open new pools and watch positions on Palantius,
// the Liquidity Book v2.2 DLMM on Robinhood Chain (chain 4663, gas coin ETH), from a chat. Each Telegram user gets a
// bot wallet on Robinhood Chain (wallets.mjs) that this bot signs for. Every move of money is shown first and runs only
// after the user presses Confirm (which expires), with one exception the user turns on: the agent (/agent, agent.mjs) in
// Auto mode, after its opt-in screen, signs within the user's rules without asking each time. Users can take their key
// with /export at any time. Swaps, liquidity, the agent and wallets
// work in private chats only; in groups the bot answers /pools, /pool and /help with read-only cards. /start and Menu
// open with a short clip (assets/start.mp4, sent as a Telegram animation) under the welcome and the menu.
//
// Cap (MAX_ETH, default 1 ETH): one swap, or one deposit, may be worth at most that much. ETH (and WETH) counts
// as itself. Any other token is valued in ETH through Palantius: LBQuoter's best route to WETH (direct, or one hop
// through USDG) at the price before slippage, and when no pool can fill that quote, the active-bin price of the
// deepest Palantius pools on the way to WETH (for a first deposit, that is the new pool's own opening price). A deposit
// counts both of its sides. An amount that no Palantius pool prices in ETH yet cannot be checked: the preview says so
// and it is not capped. Removing liquidity, withdrawals and new pools are not capped. The bot charges no fee.
//
//   env TELEGRAM_BOT_TOKEN  the bot's token from @BotFather (a host secret)
//   env BOT_MASTER_KEY      32 bytes of hex every wallet key is derived from (a host secret, with an offline backup)
//   env RPC                 Robinhood Chain RPCs for reads, comma separated, tried in order
//   env SEND_RPC            RPCs that take transactions (default: the RPC entries that are not the site's read-only proxy)
//   env MAX_ETH             the cap on one swap or deposit, in ETH (default 1)
//   env CONFIRM_SEC         how long a Confirm button stays valid (default 120)
//   env ALERT_SEC           how often range alerts are checked (default 180)
//   env AGENT_SEC           how often the agent's watcher looks at the pools in each user's rules (default 180)
//   env AGENT_BACKOFF_SEC   the first wait after an Auto action fails, doubled after the next (default 300)
//   env AGENT_CONFIRM_SEC   how long a plan's Confirm button stays valid in Ask me mode (default 900)
//   env DATA_DIR            where users.json lives (default ./data; /data in the image)
//   env FORUM_ADMIN_KEY     the forum moderators' key (forum.mjs, palantius.app/forum#k=<key>); unset: no moderation
//   env DEPLOYMENTS_FILE    another deployment record instead of ../data/deployments.json (tests only)
//   env TELEGRAM_API        the Bot API base (tests point it at a mock)
// GET / on PORT shows the bot's state (no secrets).
import { createServer, request as httpRequest } from 'node:http';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseUnits, isAddress, getAddress } from 'viem';
import * as C from './chain.mjs';
import * as T from './tg.mjs';
import * as S from './store.mjs';
import { checkMaster, keyFor } from './wallets.mjs';
import { idFromPrice, priceFromId, getPriceFromId128, feeToPercent } from '../js/dlmm/math.js';
import { buildDistribution, previewAmounts } from '../js/dlmm/strategy.js';
import { liquidityParameters, swapPath, withSlippage, fn } from '../js/dlmm/calls.js';
import { buildTransactions } from '../js/dlmm/agent.js';
import * as AG from './agent.mjs';
import { serveShare, saveCard } from './share.mjs';
import { createPnl } from './pnl.mjs';
import { renderPnl } from './pnl-card.mjs';
import { createForum } from './forum.mjs';

const SITE = 'https://palantius.app';
const BOT_URL = 'https://t.me/palantius_bot';
let USERNAME = 'palantius_bot'; // replaced by getMe at start; always compared in lowercase
const MASTER = (() => { try { return checkMaster((process.env.BOT_MASTER_KEY || '').trim()); } catch { return null; } })();
const MAX_ETH = parseUnits(process.env.MAX_ETH || '1', 18);
const CONFIRM_MS = Number(process.env.CONFIRM_SEC || 120) * 1000;
const ALERT_MS = Math.max(2, Number(process.env.ALERT_SEC || 180)) * 1000;
const AGENT_MS = Math.max(2, Number(process.env.AGENT_SEC || 180)) * 1000;
const AGENT_BACKOFF_MS = Math.max(1, Number(process.env.AGENT_BACKOFF_SEC || 300)) * 1000;
const AGENT_CONFIRM_MS = Math.max(10, Number(process.env.AGENT_CONFIRM_SEC || 900)) * 1000;
const AGENT_GAP_MS = 250; // between users in one watcher pass, so the RPC sees a steady trickle, not a burst
const DEFAULT_SLIP = 50; // 0.5%, the pool page's default
const MAX_SIDE = 100; // bins each side of the price one deposit may use (201 bins at most, about 20M gas into new bins)
const BIN_CHOICES = [5, 10, 25, 50];
const SHAPES = { spot: 'Spot', curve: 'Curve', bidask: 'Bid-Ask' };
const ZERO = '0x0000000000000000000000000000000000000000';
const state = { started: new Date().toISOString(), token: T.hasToken, master: !!MASTER, live: C.LIVE, username: null, polls: 0, updates: 0, lastPoll: null, lastError: null, alertChecks: 0, alertsSent: 0, agentChecks: 0, agentPlansSent: 0, agentActions: 0, agentFailures: 0 };
const log = (...a) => console.log(new Date().toISOString(), ...a);

// PnL cards (pnl.mjs): any wallet's position in a Palantius pool, read from the chain, drawn on the art of the gate
// (pnl-card.mjs) and kept as a share card pnl-<id> (share.mjs). palantius.app/api/pnl/* reaches /pnl/* here.
const PNL = createPnl({
  rpc: (method, params) => C.pub.request({ method, params }),
  pub: C.pub, allPairs: C.allPairs, pairAt: C.pairAt, positionIn: C.positionIn,
  startBlock: Number(JSON.parse(readFileSync(process.env.DEPLOYMENTS_FILE || new URL('../data/deployments.json', import.meta.url), 'utf8')).startBlock) || 136_204_963,
  dir: process.env.DATA_DIR || './data', render: renderPnl, saveCard: (key, png, meta) => saveCard(key, png, meta), log,
});
// the Palantius Forum (forum.mjs): wallet-signed threads at palantius.app/forum. 
// a wallet may post once it has been used on Robinhood Chain (sent a transaction, or holds ETH).
// env FORUM_ADMIN_KEY turns the moderator tools on (palantius.app/forum#k=<key>).
const FORUM = createForum({
  verify: ({ address, message, signature }) => C.pub.verifyMessage({ address: getAddress(address), message, signature }),
  canPost: async (a) => {
    const [n, eth] = await Promise.all([C.pub.getTransactionCount({ address: getAddress(a) }), C.pub.getBalance({ address: getAddress(a) })]);
    return n > 0 || eth > 0n ? true : 'This wallet has not been used on Robinhood Chain yet: it needs to hold ETH, or to have sent a transaction there.';
  },
  adminKey: process.env.FORUM_ADMIN_KEY || '',
  log,
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ================================================================== formatting */
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
/** raw units -> a short decimal string, rounded down: 4 decimals (2 from 1,000 up), 4 significant digits below 1 */
function amt(raw, d, sig = 4) {
  const v = BigInt(raw ?? 0);
  if (v === 0n) return '0';
  const neg = v < 0n, a = neg ? -v : v, base = 10n ** BigInt(d);
  const whole = a / base, frac = (a % base).toString().padStart(d, '0');
  let f;
  if (whole > 0n) f = frac.slice(0, whole >= 1000n ? 2 : 4);
  else { const z = frac.search(/[1-9]/); f = frac.slice(0, Math.min(d, z + sig)); }
  f = f.replace(/0+$/, '');
  return (neg ? '-' : '') + whole.toLocaleString('en-US') + (f ? '.' + f : '');
}
function num(n, { dp = 4, sig = 3 } = {}) {
  if (!Number.isFinite(n) || n === 0) return '0';
  const a = Math.abs(n);
  if (a >= 1000) return n.toLocaleString('en-US', { maximumFractionDigits: 0 });
  if (a >= 1) return n.toLocaleString('en-US', { maximumFractionDigits: dp });
  const z = Math.floor(-Math.log10(a));
  return n.toFixed(Math.min(z + sig, 18)).replace(/0+$/, '').replace(/\.$/, '');
}
function fmtPrice(p) {
  if (!Number.isFinite(p) || p <= 0) return '-';
  if (p >= 1e6) return p.toLocaleString('en-US', { maximumFractionDigits: 0 });
  if (p >= 1) return p.toLocaleString('en-US', { maximumFractionDigits: p >= 1000 ? 2 : 4 });
  return String(Number(p.toPrecision(4)));
}
const ethAmt = (wei) => `${amt(wei, 18)} ETH`;
const pct = (f, dp = 2) => `${(f * 100).toFixed(dp)}%`;
const pct3 = (f) => `${(f * 100).toFixed(3).replace(/\.?0+$/, '')}%`; // 0.25%, 0.253%
const impactTxt = (f) => (f < 0.0001 ? 'under 0.01%' : pct(f));
const feeTxt = (fee) => { const p = feeToPercent(fee); return `${p < 0.1 ? p.toFixed(3) : p.toFixed(2)}`.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '') + '%'; };
const sym = (t) => (C.isWeth(t.a) ? 'ETH' : t.s); // WETH reads as ETH, as on the site: the router wraps and unwraps it
const S_ = (t) => esc(sym(t));
const pairName = (p) => `${sym(p.x)} / ${sym(p.y)}`;
const pairShort = (p) => `${sym(p.x)}/${sym(p.y)} ${p.binStep}`;
const poolPage = (pair) => `${SITE}/pool/${pair}`;
const txLink = (h, label = 'View on the explorer') => `<a href="${C.txUrl(h)}">${label}</a>`;
const utcNow = () => new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
const utcAt = (sec) => new Date(sec * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
const nowSec = () => Math.floor(Date.now() / 1000);
const priceAt = (p, id) => priceFromId(id, p.binStep, p.x.d, p.y.d);
const per = (p) => `${S_(p.y)} per ${S_(p.x)}`;

/* ================================================================== per-user plumbing */
const locks = new Map();
function locked(id, fn) {
  const prev = locks.get(id) || Promise.resolve();
  const next = prev.then(fn, fn);
  locks.set(id, next.catch(() => {}));
  return next;
}
const pending = new Map(); // confirm id -> { user, kind, data, exp }
const used = new Set(); // confirm ids already run, so a second tap says so
function propose(user, kind, data, ttl = CONFIRM_MS) {
  const id = randomBytes(6).toString('hex');
  pending.set(id, { user, kind, data, exp: Date.now() + ttl });
  for (const [k, v] of pending) if (v.exp < Date.now() - 600e3) pending.delete(k);
  return id;
}
const confirmRow = (id, label) => [[label, `ok:${id}`], ['Cancel', `no:${id}`]];
const ttlText = () => (CONFIRM_MS >= 60e3 ? `${Math.round(CONFIRM_MS / 60e3)} minute${Math.round(CONFIRM_MS / 60e3) === 1 ? '' : 's'}` : `${Math.round(CONFIRM_MS / 1000)} seconds`);
const expiresLine = () => `This confirmation expires in ${ttlText()}.`;
const PER_MIN = Number(process.env.RATE_PER_MIN || 30);
const recent = new Map();
/** a soft flood guard: false while under `max` a minute, then 'first' once (to say so), then true */
function tooFast(id, max = PER_MIN) {
  const now = Date.now(), list = (recent.get(id) || []).filter((t) => now - t < 60e3);
  list.push(now); recent.set(id, list);
  if (recent.size > 20000) recent.delete(recent.keys().next().value);
  return list.length > max + 1 ? true : list.length === max + 1 ? 'first' : false;
}
const flows = new Map(); // user -> { kind, d, exp }
const flowOf = (user) => { const f = flows.get(user); if (f && f.exp < Date.now()) { flows.delete(user); return null; } return f || null; };
const startFlow = (user, kind, d = {}) => { const f = { kind, d, exp: Date.now() + 30 * 60e3 }; flows.set(user, f); return f; };
const keyOf = (user) => keyFor(MASTER, user);
const addrOf = (user) => C.addressOf(keyOf(user));
const slipOf = (user) => S.user(user)?.slip || DEFAULT_SLIP;
// "Max" and "all" of ETH keep some back for the transactions that follow (approvals, a removal, a withdrawal): 30M gas
// at today's base fee (a 201-bin deposit into new bins uses about 20M; 0.0006 ETH at 0.02 gwei), and never less than
// 0.0003 ETH in case L1 data costs rise.
const RESERVE_FLOOR = parseUnits('0.0003', 18);
const gasReserve = (gp) => { const r = gp * 30_000_000n; return r > RESERVE_FLOOR ? r : RESERVE_FLOOR; };
// Gas in a preview is the node's estimate (chain.mjs estimate(): Robinhood Chain folds L1 data into it), including a
// call that waits on an approval. ROUGH is only for what the node cannot estimate in a preview: a wallet that holds
// less than the amount, or a token that keeps its approvals where the estimate's override does not reach. It sits
// about 1.5x to 2x above what the e2e test measured on a Robinhood Chain fork (2026-12-12): a one-hop swap 163k, an
// approval about 50k, a deposit into 11 new bins about 1.13M, a removal from 21 bins about 555k. The transactions
// themselves always go out with the node's estimate.
const ROUGH = { swapHop: 300_000n, approve: 80_000n, deposit: 300_000n, depositBin: 150_000n, remove: 200_000n, removeBin: 40_000n };
/** `cost` plus the node's estimate of each exact approval [[token, amount]] that goes first; null when one fails */
async function withApprovals(cost, from, approvals) {
  let total = cost;
  for (const [token, amount] of approvals) {
    const e = await C.estimate({ ...C.approveArgs(token, C.ROUTER, amount), from });
    if (e.error) return null;
    total += e.cost;
  }
  return total;
}

const MENU = [
  [['Swap', 'm:swap'], ['Add liquidity', 'm:add'], ['Remove', 'm:remove']],
  [['Pools', 'm:pools'], ['Positions', 'm:pos'], ['Wallet', 'm:wallet'], ['Agent', 'm:agent']],
  [['Create a pool', 'm:create'], ['Alerts', 'm:alerts'], ['Help', 'm:help']],
];
const BACK = ['Menu', 'm:menu'];
const FX = ['Cancel', 'f:x'];
const FB = ['Back', 'f:b'];
const rows = (btns, n) => { const out = []; for (let i = 0; i < btns.length; i += n) out.push(btns.slice(i, i + n)); return out; };

/* ================================================================== the cap */
function capCheck(val, what) {
  if (val.wei !== null && val.wei > MAX_ETH) throw C.plain(`For now one ${what} is capped at ${ethAmt(MAX_ETH)}. This one is worth about ${ethAmt(val.wei)}. Use a smaller amount.`);
}
const capLine = (val, names) => (val.wei === null
  ? `Cap (${ethAmt(MAX_ETH)}): not checked, because no Palantius pool prices ${esc(names)} in ETH yet.`
  : `Worth about ${ethAmt(val.wei)} (cap ${ethAmt(MAX_ETH)}).`);

/** a deposit's value in ETH for the cap: both sides, plus the symbols no Palantius pool prices in ETH yet */
async function depositValue(p, ax, ay) {
  const [vx, vy] = await Promise.all([C.ethValue(p.x.a, ax), C.ethValue(p.y.a, ay)]);
  return { known: (vx.wei ?? 0n) + (vy.wei ?? 0n), unknown: [vx.wei === null ? sym(p.x) : null, vy.wei === null ? sym(p.y) : null].filter(Boolean) };
}
function depositCap(v) {
  if (v.known > MAX_ETH) throw C.plain(`For now one deposit is capped at ${ethAmt(MAX_ETH)}. This one is worth about ${ethAmt(v.known)}. Send smaller amounts.`);
  return v;
}
/** amounts typed for a pool, checked against the cap, as the flow keeps them */
async function addAmounts(words, p, user) {
  const a = await parseAddAmounts(words, p, addrOf(user));
  depositCap(await depositValue(p, a.ax, a.ay));
  return stringify(a);
}

/* ================================================================== parsing */
function parseAmount(s, d) {
  let t = String(s || '').trim();
  t = /^\d+,\d{1,2}$/.test(t) ? t.replace(',', '.') : t.replace(/,/g, '');
  if (!/^(\d+(\.\d*)?|\.\d+)$/.test(t)) throw C.plain(`"${esc(s)}" is not an amount. Use a number like 0.5.`);
  const [w, f = ''] = t.split('.');
  if (f.length > d) throw C.plain(`That token has ${d} decimals, and "${esc(s)}" has more.`);
  return BigInt(w || '0') * 10n ** BigInt(d) + BigInt((f + '0'.repeat(d)).slice(0, d) || '0');
}
const isAmountWord = (w) => /^(all|max|\d+(\.\d+)?%|\d+([.,]\d*)?|\.\d+)$/i.test(String(w || ''));
/** "1.5", "50%", "all" -> { text } or { pct } */
function amountSpec(s) {
  if (/^(all|max)$/i.test(s)) return { pct: 100 };
  const p = /^(\d+(?:\.\d+)?)%$/.exec(s);
  if (p) { const v = Number(p[1]); if (!(v > 0 && v <= 100)) throw C.plain('A percentage goes from above 0 to 100.'); return { pct: v }; }
  return { text: s };
}
/** an amount spec against a balance (ETH keeps its gas reserve) */
function resolveSpec(spec, t, bal, reserve) {
  if (spec.text !== undefined) return parseAmount(spec.text, t.d);
  const base = t.native ? (bal > reserve ? bal - reserve : 0n) : bal;
  return spec.pct >= 100 ? base : (base * BigInt(Math.round(spec.pct * 100))) / 10000n;
}

/* ================================================================== tokens and pools */
const ETH_T = Object.freeze({ a: C.WETH, s: 'ETH', d: 18, native: true });
const asT = (t) => (C.isWeth(t.a) ? ETH_T : { a: t.a, s: t.s, d: t.d });
/** the listed tokens (js/tokens.js) and every token in a Palantius pool, by address */
async function knownTokens() {
  const m = new Map(C.LISTED.map((t) => [t.a, { a: t.a, s: t.s, d: t.d }]));
  for (const p of await C.allPairs().catch(() => [])) for (const t of [p.x, p.y]) if (!m.has(t.a)) m.set(t.a, { a: t.a, s: t.s, d: t.d });
  return m;
}
/** a token by symbol or address. ETH and WETH mean native ETH (the router wraps it); raw: WETH stays the ERC-20 */
async function findToken(arg, { raw = false } = {}) {
  const a = String(arg || '').trim().replace(/^\$/, '');
  if (!a) throw C.plain('Which token? Use its symbol, like USDG or NVDA, or paste its address.');
  if (/^0x[0-9a-fA-F]{40}$/.test(a)) {
    if (C.isWeth(a)) return raw ? { a: C.WETH, s: 'WETH', d: 18 } : ETH_T;
    try { return await C.tokenMeta(a); } catch { throw C.plain('That address is not a token on Robinhood Chain.'); }
  }
  const u = a.toUpperCase();
  if (u === 'ETH') return ETH_T;
  if (u === 'WETH') return raw ? { a: C.WETH, s: 'WETH', d: 18 } : ETH_T;
  const hits = [...(await knownTokens()).values()].filter((t) => t.s.toUpperCase() === u);
  if (hits.length === 1) return asT(hits[0]);
  if (hits.length > 1) throw C.plain(`More than one token uses the symbol ${esc(a)}. Paste the address of the one you mean.`);
  throw C.plain(`No listed token is called ${esc(a)}. Paste its address instead.`);
}

/** a pool's liquidity in its quote token (raw) and in ETH (a Number, or null when nothing prices it) */
function tvl(p, ps) {
  const y = p.reserveY + ((p.reserveX * p.price128) >> 128n);
  const h = C.spotEth(p.y.a, y, ps);
  return { y, eth: h === null ? null : Number(h) / 1e18 };
}
const byLiquidity = (list, ps) => list.map((p) => ({ p, v: tvl(p, ps) }))
  .sort((a, b) => (b.v.eth ?? -1) - (a.v.eth ?? -1) || (b.v.y > a.v.y ? 1 : b.v.y < a.v.y ? -1 : 0) || (a.p.index ?? 0) - (b.p.index ?? 0))
  .map((x) => x.p);
/** pools for a query: a pool address, a token address, "WETH/USDG", "NVDA USDG 25", or one symbol */
async function findPools(q) {
  const s = String(q || '').trim();
  if (!s) throw C.plain('Which pool? Use a pair like NVDA/USDG, a token, or paste the pool address.');
  const search = async (ps) => {
    if (/^0x[0-9a-fA-F]{40}$/.test(s)) {
      const a = getAddress(s);
      const hit = ps.find((p) => p.pair === a);
      return hit ? [hit] : ps.filter((p) => p.x.a === a || p.y.a === a);
    }
    const parts = s.split(/\s*\/\s*|\s+/).filter(Boolean);
    let step = null;
    if (parts.length > 1 && /^\d{1,3}$/.test(parts.at(-1))) step = Number(parts.pop());
    if (parts.length > 2) throw C.plain('Name a pool with two tokens, like NVDA/USDG, or paste its address.');
    const toks = [];
    for (const w of parts) toks.push(await findToken(w));
    if (toks.length === 2 && toks[0].a === toks[1].a) return [];
    return ps.filter((p) => toks.every((t) => p.x.a === t.a || p.y.a === t.a) && (!step || p.binStep === step));
  };
  let ps = await C.allPairs();
  let list = await search(ps);
  if (!list.length) { ps = await C.allPairs(0); list = await search(ps); }
  return byLiquidity(list, ps);
}
const noPool = (q) => C.plain(`No Palantius pool matches ${esc(q)}. /pools lists them, and /create opens a new one.`);

/* ================================================================== pool cards */
const LEVELS = '▁▂▃▄▅▆▇█';
async function poolCard(pairAddr, { group = false } = {}) {
  const [p, ps] = await Promise.all([C.pairAt(pairAddr), C.allPairs()]);
  const { activeId, bins } = await C.binsAround(p.pair, 10, 10);
  const vals = bins.map((b) => Number(b.y) / 10 ** p.y.d + (Number(b.x) / 10 ** p.x.d) * priceAt(p, b.id));
  const max = Math.max(0, ...vals);
  const v = tvl(p, ps);
  const lines = [
    `<b>${esc(pairName(p))}</b> · bin step ${p.binStep}`,
    `Price: <b>${fmtPrice(p.price)}</b> ${per(p)}`,
    `Fee now: ${feeTxt(p.fees.totalFee)} (base ${feeTxt(p.fees.baseFee)}; ${p.fees.protocolShare / 100}% of each fee goes to the protocol)`,
    v.y > 0n ? `Liquidity: ${amt(v.y, p.y.d)} ${S_(p.y)}${v.eth !== null && !C.isWeth(p.y.a) ? ` (about ${num(v.eth)} ETH)` : ''}` : 'Liquidity: none yet',
    ...(v.y > 0n ? [`Holds ${amt(p.reserveX, p.x.d)} ${S_(p.x)} + ${amt(p.reserveY, p.y.d)} ${S_(p.y)}`] : []),
    '',
  ];
  if (max > 0) {
    const bar = bins.map((b, i) => {
      const c = vals[i] > 0 ? LEVELS[Math.min(7, Math.max(0, Math.ceil((vals[i] / max) * 8) - 1))] : '·';
      return b.id === activeId ? `[${c}]` : c;
    }).join('');
    lines.push(`Bins near the price, ${(p.binStep / 100).toFixed(2)}% apart:`, `<code>${bar}</code>`,
      `${S_(p.y)} on the left, ${S_(p.x)} on the right, [ ] is the bin at the price.`,
      `${fmtPrice(priceAt(p, bins[0].id))} to ${fmtPrice(priceAt(p, bins.at(-1).id))} ${per(p)}`);
  } else lines.push('No liquidity near the price yet. Trading starts once someone adds some around it.');
  lines.push('', `<code>${p.pair}</code>`, `<a href="${poolPage(p.pair)}">Pool page</a> · <a href="${C.addrUrl(p.pair)}">Explorer</a>`);
  if (group) {
    lines.push('', 'To swap or add liquidity, open the bot in a private chat.');
    return { text: lines.join('\n'), buttons: [[['Open in the bot', { url: `${BOT_URL}?start=p_${p.pair.slice(2).toLowerCase()}` }], ['Pool page', { url: poolPage(p.pair) }]]], fresh: true };
  }
  return {
    text: lines.join('\n'),
    buttons: [[['Swap', `sw:p:${p.pair}`], ['Add liquidity', `ad:p:${p.pair}`], ['Remove', `rm:p:${p.pair}`]], [['Pool page', { url: poolPage(p.pair) }], ['Refresh', `pr:${p.pair}`]]],
    fresh: true,
  };
}

async function viewPools(group = false, fresh = false) {
  const ps = await C.allPairs(fresh ? 0 : 5_000);
  if (!ps.length) {
    return { text: '<b>Palantius pools</b>\nNo pools yet. /create opens the first one.', buttons: group ? [[['Open the bot', { url: BOT_URL }]]] : [[['Create a pool', 'm:create'], BACK]] };
  }
  const top = byLiquidity(ps, ps).slice(0, 5);
  const newest = [...ps].sort((a, b) => (b.index ?? 0) - (a.index ?? 0)).slice(0, 5);
  const line = (p, i) => {
    const v = tvl(p, ps);
    return `${i + 1}. <b>${esc(pairName(p))}</b> · bin step ${p.binStep}\n    ${fmtPrice(p.price)} ${per(p)} · ${v.y > 0n ? `liquidity ${amt(v.y, p.y.d, 3)} ${S_(p.y)}${v.eth !== null && !C.isWeth(p.y.a) ? ` (about ${num(v.eth)} ETH)` : ''}` : 'no liquidity yet'}`;
  };
  const seen = new Set(), btns = [];
  for (const p of [...top, ...newest]) if (!seen.has(p.pair)) { seen.add(p.pair); btns.push([pairShort(p), `p:${p.pair}`]); }
  const kb = rows(btns, 2);
  kb.push(group ? [['Refresh', 'pl']] : [['Refresh', 'pl'], ['Create a pool', 'm:create'], BACK]);
  return { text: `<b>Palantius pools</b> · ${ps.length} in all\n\n<b>Biggest by liquidity</b>\n${top.map(line).join('\n')}\n\n<b>Newest</b>\n${newest.map(line).join('\n')}\n\nTap a pool for its card.`, buttons: kb };
}

/** /pool <query>: one match is its card, several are a pick list */
async function poolQuery(q, { group = false } = {}) {
  const list = await findPools(q);
  if (!list.length) throw noPool(q);
  if (list.length === 1) return poolCard(list[0].pair, { group });
  return { text: `<b>${list.length} pools match ${esc(q)}</b>\nPick one for its card.`, buttons: [...rows(list.slice(0, 12).map((p) => [pairShort(p), `p:${p.pair}`]), 2), ...(group ? [] : [[BACK]])] };
}

/* ================================================================== start, help, wallet */
function startCaption(addr, bal) {
  return `<b>Palantius</b>
Liquidity in bins on Robinhood Chain. Swap, add liquidity in your own shape, and watch your range from this chat.

<b>Your wallet</b> · Robinhood Chain
<code>${addr}</code>
Balance: ${bal === null ? 'not read yet' : ethAmt(bal)}

To fund it, send ETH on Robinhood Chain (chain id 4663) to this address. Tokens on Robinhood Chain can go there too. Gas is paid in ETH.

This bot holds the key to the wallet. /export shows it. For now one swap or deposit is capped at ${ethAmt(MAX_ETH)}.`;
}

// /start and Menu: the clip as a looping GIF (Telegram's sendAnimation) with the welcome as its caption and the menu
// below. The clip is uploaded once; Telegram's file_id is kept in the store (meta startAnimation) and reused. A
// caption is capped at 1024 characters as shown: a longer welcome goes out as a short caption, then the full text.
// Any failure falls back to the plain text welcome.
const ANIM = { file: new URL('./assets/start.mp4', import.meta.url), thumb: new URL('./assets/start-thumb.jpg', import.meta.url) };
const CAPTION_MAX = 1024;
const shownLength = (html) => html.replace(/<[^>]+>/g, '').replace(/&(amp|lt|gt|quot);/g, '_').length;
async function sendStart(user, chat) {
  const addr = addrOf(user);
  const bal = await C.ethOf(addr).catch(() => null);
  const text = startCaption(addr, bal);
  const fits = shownLength(text) <= CAPTION_MAX;
  const caption = fits ? text : '<b>Palantius</b>\nLiquidity in bins on Robinhood Chain.';
  const buttons = fits ? MENU : null;
  const sent = async () => { if (!fits) await T.send(chat, text, MENU); };
  const known = S.meta('startAnimation');
  if (known) {
    try { const r = await T.sendAnimation(chat, known, caption, buttons); await sent(); return r; }
    catch (e) { log('animation by file_id refused', e.message); S.meta('startAnimation', null); }
  }
  try {
    const data = readFileSync(ANIM.file);
    let thumb = null;
    try { thumb = readFileSync(ANIM.thumb); } catch {}
    const r = await T.sendAnimationFile(chat, { data, thumb, width: 960, height: 542, duration: 6 }, caption, buttons);
    const id = r?.animation?.file_id || r?.document?.file_id || r?.video?.file_id;
    if (id) S.meta('startAnimation', id);
    await sent();
    return r;
  } catch (e) {
    log('animation upload failed', e.message);
    return T.send(chat, text, MENU);
  }
}

const HELP = () => `<b>Palantius</b>
Liquidity in bins on Robinhood Chain, from this chat.

<b>Trade</b>
/swap 0.1 ETH USDG  a quote, then Confirm
/swap  step by step
/slippage 0.5  your slippage in percent

<b>Liquidity</b>
/pools  the biggest and newest pools
/pool NVDA/USDG  a pool card: price, fee, bins
/add WETH/USDG 0.1 ETH 145 USDG curve 10  or /add step by step
/positions  your ranges, amounts and value
/remove NVDA/USDG 50%  or /remove step by step
/create TSLA WETH 25 0.24  open a new pool
/alerts on  a message when a position leaves its range
/agent  rules for an agent that puts a position back around the price when it leaves its range

<b>Wallet</b>
/wallet  ETH and token balances
/withdraw 0.05 ETH 0xAddress  or all, or a token
/export  show your wallet key

ETH and WETH are one here: the bot wraps and unwraps it, so a WETH pool reads as ETH.
Shapes: Spot puts the same in every bin, Curve most near the price, Bid-Ask most at the edges.
Every move of money shows the numbers first and waits for Confirm, except the agent in Auto mode, which you turn on yourself in /agent. No bot fee. For now one swap or deposit is capped at ${ethAmt(MAX_ETH)}, valued through Palantius's pools.
${SITE}`;

async function viewWallet(user) {
  const addr = addrOf(user);
  const toks = [...(await knownTokens()).values()];
  const [bal, held, ps, pos] = await Promise.all([
    C.ethOf(addr), C.tokensOf(toks.map((t) => t.a), addr), C.allPairs().catch(() => []), C.positionsOf(addr, S.user(user)?.pos).catch(() => null),
  ]);
  const lines = [];
  for (const t of toks) {
    const b = held.get(t.a) || 0n;
    if (b <= 0n) continue;
    const v = C.isWeth(t.a) ? null : C.spotEth(t.a, b, ps);
    lines.push(`${esc(C.isWeth(t.a) ? 'WETH (wrapped ETH)' : t.s)}  ${amt(b, t.d)}${v !== null && v > 0n ? ` · about ${ethAmt(v)}` : ''}`);
  }
  const posLine = pos === null ? 'Could not read your positions just now.' : pos.length ? `${pos.length} position${pos.length === 1 ? '' : 's'}, ${pos.filter((x) => x.inRange).length} in range. /positions shows them.` : 'None yet.';
  const text = `<b>Your wallet</b> · Robinhood Chain
<code>${addr}</code>

ETH: <b>${ethAmt(bal)}</b>

<b>Tokens</b>
${lines.length ? lines.join('\n') : 'None yet.'}

<b>Liquidity</b>
${posLine}

To fund it, send ETH or tokens on Robinhood Chain (chain id 4663) to the address above.
<a href="${C.addrUrl(addr)}">The wallet on the explorer</a>`;
  return { text, buttons: [[['Refresh', 'm:wallet'], ['Swap', 'm:swap'], ['Withdraw', 'm:withdraw']], [['Positions', 'm:pos'], ['Export key', 'm:export'], BACK]] };
}

/* ================================================================== swap */
const swapNext = (d) => (!d.from ? 'from' : !d.to ? 'to' : 'amount');
async function swapChoices(user, exclude) {
  const addr = addrOf(user);
  const ps = await C.allPairs().catch(() => []);
  const m = new Map([[C.WETH, ETH_T]]);
  for (const p of byLiquidity(ps, ps)) for (const t of [p.x, p.y]) if (!m.has(t.a)) m.set(t.a, asT(t));
  const listed = C.LISTED.filter((t) => !m.has(t.a));
  if (listed.length) {
    const held = await C.tokensOf(listed.map((t) => t.a), addr).catch(() => new Map());
    for (const t of listed) if ((held.get(t.a) || 0n) > 0n) m.set(t.a, asT(t));
  }
  return [...m.values()].filter((t) => t.a !== exclude).slice(0, 12);
}
async function swapPrompt(user) {
  const f = flowOf(user), d = f.d, step = swapNext(d);
  const head = (n) => `<b>Swap</b> · step ${n} of 3\n`;
  if (step === 'from') {
    const ch = await swapChoices(user);
    return { text: `${head(1)}What do you swap from? Tap a token or type its symbol.\n\nOr all at once: <code>/swap 0.1 ETH USDG</code>`, buttons: [...rows(ch.map((t) => [sym(t), `sw:f:${t.a}`]), 4), [FX]] };
  }
  if (step === 'to') {
    const ch = await swapChoices(user, d.from.a);
    return { text: `${head(2)}From: <b>${S_(d.from)}</b>\n\nWhat do you swap to? Tap a token or type its symbol.`, buttons: [...rows(ch.map((t) => [sym(t), `sw:t:${t.a}`]), 4), [FB, FX]] };
  }
  const addr = addrOf(user);
  const bal = d.from.native ? await C.ethOf(addr) : await C.tokenOf(d.from.a, addr);
  return {
    text: `${head(3)}<b>${S_(d.from)}</b> to <b>${S_(d.to)}</b>\nYou hold ${amt(bal, d.from.d)} ${S_(d.from)}.\n\nHow much ${S_(d.from)}? Reply with a number, or tap a share of your balance.${d.from.native ? ' Max keeps a little ETH for gas.' : ''}`,
    buttons: [[['25%', 'sw:a:25'], ['50%', 'sw:a:50'], ['Max', 'sw:a:100']], [['Flip', 'sw:flip'], FB, FX]],
  };
}
async function swapInput(user, text) {
  const f = flowOf(user), d = f.d;
  f.exp = Date.now() + 30 * 60e3;
  const step = swapNext(d);
  if (step === 'from') { d.from = await findToken(text); return swapPrompt(user); }
  if (step === 'to') { const t = await findToken(text); if (t.a === d.from.a) throw C.plain('Pick a different token from the one you swap from.'); d.to = t; return swapPrompt(user); }
  return prepareSwap(user, d.from, d.to, amountSpec(text.trim()));
}
/** "/swap 0.1 ETH USDG", "/swap 50% USDG to ETH", "/swap NVDA USDG" */
async function swapCommand(user, args) {
  const words = args.filter((w) => !/^(to|for|into|->|>)$/i.test(w));
  if (!words.length) { startFlow(user, 'swap'); return swapPrompt(user); }
  const spec = isAmountWord(words[0]) ? amountSpec(words.shift()) : null;
  const toks = [];
  for (const w of words.slice(0, 2)) toks.push(await findToken(w));
  if (toks.length === 2 && toks[0].a === toks[1].a) throw C.plain('Pick two different tokens.');
  if (spec && toks.length === 2) { flows.delete(user); return prepareSwap(user, toks[0], toks[1], spec); }
  startFlow(user, 'swap', { from: toks[0], to: toks[1] });
  return swapPrompt(user);
}
const routeTxt = (route) => route.map((a) => (C.isWeth(a) ? 'ETH' : esc(C.QUOTES.find((q) => q.a === a)?.s || C.LISTED.find((t) => t.a === a)?.s || a.slice(0, 8)))).join(' > ');

async function prepareSwap(user, tin, tout, spec) {
  if (tin.a === tout.a) throw C.plain('Pick two different tokens.');
  const addr = addrOf(user);
  const [hb, tb, gp] = await Promise.all([C.ethOf(addr), tin.native ? Promise.resolve(0n) : C.tokenOf(tin.a, addr), C.gasPrice()]);
  const have = tin.native ? hb : tb;
  const amountIn = resolveSpec(spec, tin, have, gasReserve(gp));
  if (amountIn <= 0n) throw C.plain(spec.pct ? `Your wallet holds no ${S_(tin)} to swap${tin.native ? ' after gas' : ''}.` : 'Enter an amount above zero.');
  if (tin.native) capCheck({ wei: amountIn }, 'swap'); // ETH in is its own value: check before asking the pools
  const q = await C.bestQuote(tin.a, tout.a, amountIn);
  if (!q) {
    throw C.plain((await C.hasRoute(tin.a, tout.a))
      ? `The pools are too thin to swap ${amt(amountIn, tin.d)} ${S_(tin)} for ${S_(tout)} in one go. Try less.`
      : `No Palantius pool trades ${S_(tin)} for ${S_(tout)} yet. /pools lists the pools.`);
  }
  const val = tin.native ? { wei: amountIn, how: 'eth' } : tout.native ? { wei: q.virtualOut, how: 'quote' } : await C.ethValue(tin.a, amountIn);
  capCheck(val, 'swap');
  const slip = slipOf(user);
  const min = withSlippage(q.amountOut, slip);
  const needApprove = !tin.native && (await C.allowance(tin.a, addr, C.ROUTER)) < amountIn;
  let gasCost = null;
  if (have >= amountIn) {
    // the node's estimate of the swap; before its approval, with that approval granted for the estimate only
    const grants = needApprove ? [{ contract: tin.a, spender: C.ROUTER }] : [];
    const est = await C.estimate({ ...swapEstimateArgs(addr, q, amountIn, min, tin.native, tout.native, await C.deadline()), grants });
    if (est.error && !needApprove) {
      return { text: `<b>Swap ${amt(amountIn, tin.d)} ${S_(tin)} for ${S_(tout)}</b>\nThe swap would fail: ${esc(C.explain(est.error))}`, buttons: [[['Wallet', 'm:wallet'], BACK]] };
    }
    if (!est.error) gasCost = await withApprovals(est.cost, addr, needApprove ? [[tin.a, amountIn]] : []);
  }
  gasCost ??= gp * (BigInt(q.pairs.length) * ROUGH.swapHop + (needApprove ? ROUGH.approve : 0n));
  const rate = (Number(q.amountOut) / 10 ** tout.d) / (Number(amountIn) / 10 ** tin.d);
  const feeAmt = q.pairs.length === 1 ? (amountIn * q.fees[0]) / 10n ** 18n : null;
  const lines = [
    `<b>Swap ${amt(amountIn, tin.d)} ${S_(tin)} for ${S_(tout)}</b>`,
    `You get about <b>${amt(q.amountOut, tout.d)} ${S_(tout)}</b>`,
    `Minimum: ${amt(min, tout.d)} ${S_(tout)} (${slip / 100}% slippage)`,
    `Price: 1 ${S_(tin)} = ${fmtPrice(rate)} ${S_(tout)}`,
    `Price impact: ${impactTxt(q.impact)}`,
    `Pool fee: ${pct3(q.feeFrac)}${feeAmt !== null ? ` (${amt(feeAmt, tin.d)} ${S_(tin)})` : ''}`,
    `Route: ${routeTxt(q.route)} (bin step ${q.binSteps.join(', ')})`,
    `Gas: about ${ethAmt(gasCost)}${needApprove ? `, with a first transaction that lets the router take exactly this much ${S_(tin)}` : ''}`,
    capLine(val, sym(tin)),
  ];
  if (q.impact > 0.05) lines.push(`Large trade: it moves the price ${pct(q.impact, 1)}.`);
  lines.push('', `Wallet: ${ethAmt(hb)}${tin.native ? '' : ` · ${amt(tb, tin.d)} ${S_(tin)}`}`);
  if (have < amountIn) {
    lines.push('', `<b>Not enough ${S_(tin)}.</b> Send at least ${amt(amountIn - have, tin.d)} more ${S_(tin)} on Robinhood Chain to <code>${addr}</code>.`);
    return { text: lines.join('\n'), buttons: [[['Wallet', 'm:wallet'], BACK]] };
  }
  if (hb < gasCost + (tin.native ? amountIn : 0n)) {
    lines.push('', `<b>Not enough ETH for gas.</b> Send at least ${ethAmt(gasCost + (tin.native ? amountIn : 0n) - hb)} more ETH on Robinhood Chain to <code>${addr}</code>.`);
    return { text: lines.join('\n'), buttons: [[['Wallet', 'm:wallet'], BACK]] };
  }
  lines.push('', expiresLine());
  flows.delete(user);
  const id = propose(user, 'swap', { route: q.route, binSteps: q.binSteps, amountIn: amountIn.toString(), minOut: min.toString(), tin, tout });
  return { text: lines.join('\n'), buttons: [confirmRow(id, 'Confirm swap')] };
}
function swapEstimateArgs(from, q, amountIn, minOut, nativeIn, nativeOut, dl) {
  const path = swapPath(q.route, q.binSteps);
  if (nativeIn) return { address: C.ROUTER, abi: C.ABIS.ROUTER_ABI, functionName: 'swapExactNATIVEForTokens', args: [minOut, path, from, BigInt(dl)], value: amountIn, from };
  return { address: C.ROUTER, abi: C.ABIS.ROUTER_ABI, functionName: nativeOut ? 'swapExactTokensForNATIVE' : 'swapExactTokensForTokens', args: [amountIn, minOut, path, from, BigInt(dl)], from };
}

/* ================================================================== add liquidity */
const ADD_STEPS = ['pool', 'amounts', 'shape', 'bins'];
const addNext = (d) => (!d.pair ? 'pool' : d.ax === undefined ? 'amounts' : !d.shape ? 'shape' : !d.bins ? 'bins' : 'review');
const addHead = (s) => `<b>Add liquidity</b> · step ${ADD_STEPS.indexOf(s) + 1} of 4\n`;
async function addPrompt(user) {
  const f = flowOf(user), d = f.d, step = addNext(d);
  if (step === 'pool') {
    const ps = await C.allPairs();
    if (!ps.length) { flows.delete(user); return { text: '<b>Add liquidity</b>\nThere are no pools yet. /create opens the first one.', buttons: [[['Create a pool', 'm:create'], BACK]] }; }
    const list = (d.choices ? d.choices.map((a) => ps.find((p) => p.pair === a)).filter(Boolean) : byLiquidity(ps, ps)).slice(0, 10);
    return { text: `${addHead(step)}Which pool? Tap one, or type a pair like NVDA/USDG.\n\nOr all at once:\n<code>/add NVDA/USDG 0.5 NVDA 88 USDG curve 10</code>`, buttons: [...rows(list.map((p) => [pairShort(p), `ad:p:${p.pair}`]), 2), [FX]] };
  }
  const p = await C.pairAt(d.pair);
  const title = `<b>${esc(pairName(p))}</b> · bin step ${p.binStep}\nPrice: ${fmtPrice(p.price)} ${per(p)}`;
  if (step === 'amounts') {
    const addr = addrOf(user);
    const [bx, by] = await Promise.all([balOf(p.x, addr), balOf(p.y, addr)]);
    return {
      text: `${addHead(step)}${title}\n\nHow much? Reply like <code>1 ${S_(p.x)} 35 ${S_(p.y)}</code> for both sides, or <code>35 ${S_(p.y)}</code> for one side. 50% or all work too.\n${S_(p.y)} goes into bins at and below the price, ${S_(p.x)} at and above it.\n\nYou hold ${amt(bx, p.x.d)} ${S_(p.x)} and ${amt(by, p.y.d)} ${S_(p.y)}.`,
      buttons: [[FB, FX]],
    };
  }
  const amounts = `Amounts: ${amt(BigInt(d.ax), p.x.d)} ${S_(p.x)} + ${amt(BigInt(d.ay), p.y.d)} ${S_(p.y)}`;
  if (step === 'shape') {
    return {
      text: `${addHead(step)}${title}\n${amounts}\n\nWhich shape?\nSpot: the same in every bin.\nCurve: most near the price, less toward the edges.\nBid-Ask: most at the edges, least at the price.`,
      buttons: [[['Spot', 'ad:s:spot'], ['Curve', 'ad:s:curve'], ['Bid-Ask', 'ad:s:bidask']], [FB, FX]],
    };
  }
  if (step === 'bins') {
    return {
      text: `${addHead(step)}${title}\n${amounts} · ${SHAPES[d.shape]}\n\nHow many bins on each side of the price? Each bin is ${(p.binStep / 100).toFixed(2)}% from the next. Tap one or type a number from 1 to ${MAX_SIDE}.`,
      buttons: [BIN_CHOICES.map((n) => [String(n), `ad:b:${n}`]), [FB, FX]],
    };
  }
  return addReview(user);
}
const balOf = (t, addr) => (C.isWeth(t.a) ? C.ethOf(addr) : C.tokenOf(t.a, addr));
/** "0.5 NVDA 88 USDG", "88 USDG", "0.5 88" (X then Y), "all USDG", "50% ETH" -> { ax, ay } */
async function parseAddAmounts(words, p, addr) {
  const sideOf = (w) => {
    const u = String(w).replace(/^\$/, '').toUpperCase();
    const match = (t) => u === t.s.toUpperCase() || u === sym(t).toUpperCase() || u === t.a.toUpperCase() || (C.isWeth(t.a) && (u === 'WETH' || u === 'ETH'));
    return match(p.x) ? 'x' : match(p.y) ? 'y' : null;
  };
  const specs = { x: null, y: null };
  if (words.length === 2 && isAmountWord(words[0]) && isAmountWord(words[1])) { specs.x = amountSpec(words[0]); specs.y = amountSpec(words[1]); }
  else {
    if (!words.length || words.length % 2) throw C.plain(`Send an amount and a token, like <code>35 ${S_(p.y)}</code>, or both sides, like <code>1 ${S_(p.x)} 35 ${S_(p.y)}</code>.`);
    for (let i = 0; i < words.length; i += 2) {
      const side = sideOf(words[i + 1]);
      if (!side || !isAmountWord(words[i])) throw C.plain(`This pool takes ${S_(p.x)} and ${S_(p.y)}. Send it like <code>1 ${S_(p.x)} 35 ${S_(p.y)}</code>.`);
      specs[side] = amountSpec(words[i]);
    }
  }
  const gp = await C.gasPrice();
  const tx = C.isWeth(p.x.a) ? ETH_T : p.x, ty = C.isWeth(p.y.a) ? ETH_T : p.y;
  const ax = specs.x ? resolveSpec(specs.x, tx, specs.x.pct ? await balOf(p.x, addr) : 0n, gasReserve(gp)) : 0n;
  const ay = specs.y ? resolveSpec(specs.y, ty, specs.y.pct ? await balOf(p.y, addr) : 0n, gasReserve(gp)) : 0n;
  if (ax <= 0n && ay <= 0n) throw C.plain('Enter an amount above zero.');
  return { ax, ay };
}
async function addInput(user, text) {
  const f = flowOf(user), d = f.d;
  f.exp = Date.now() + 30 * 60e3;
  const step = addNext(d);
  const words = text.trim().split(/\s+/);
  if (step === 'pool') {
    const list = await findPools(text);
    if (!list.length) throw noPool(text);
    if (list.length > 1) { d.choices = list.map((p) => p.pair); return addPrompt(user); }
    d.pair = list[0].pair;
    const queued = d.pending;
    delete d.pending; delete d.choices;
    if (queued?.length) Object.assign(d, await addAmounts(queued, list[0], user));
  } else if (step === 'amounts') {
    Object.assign(d, await addAmounts(words, await C.pairAt(d.pair), user));
  } else if (step === 'shape') {
    const s = shapeOf(text);
    if (!s) throw C.plain('Spot, Curve or Bid-Ask? Tap a button.');
    d.shape = s;
  } else if (step === 'bins') d.bins = binsOf(text);
  return addPrompt(user);
}
const stringify = ({ ax, ay }) => ({ ax: ax.toString(), ay: ay.toString() });
const shapeOf = (w) => ({ spot: 'spot', curve: 'curve', bidask: 'bidask', 'bid-ask': 'bidask', bid: 'bidask' })[String(w).trim().toLowerCase()] || null;
function binsOf(w) {
  const n = Number(String(w).trim());
  if (!Number.isInteger(n) || n < 1 || n > MAX_SIDE) throw C.plain(`Bins on each side go from 1 to ${MAX_SIDE}.`);
  return n;
}
/** "/add NVDA/USDG 0.5 NVDA 88 USDG curve 10": the pool first, then amounts, a shape and bins in any order */
async function addCommand(user, args) {
  if (!args.length) { startFlow(user, 'add'); return addPrompt(user); }
  const [q, ...rest] = args;
  const list = await findPools(q);
  if (!list.length) throw noPool(q);
  const d = {};
  const amountWords = [];
  for (let i = 0; i < rest.length; i++) {
    const w = rest[i];
    if (shapeOf(w)) { d.shape = shapeOf(w); if (/^\d+$/.test(rest[i + 1] || '') && !/^[a-z$]/i.test(rest[i + 2] || '')) { d.bins = binsOf(rest[++i]); } continue; }
    if (/^bins?$/i.test(w)) continue;
    if (/^\d+$/.test(w) && /^bins?$/i.test(rest[i + 1] || '')) { d.bins = binsOf(w); i++; continue; }
    amountWords.push(w);
  }
  startFlow(user, 'add', d);
  if (list.length > 1) { d.choices = list.map((p) => p.pair); d.pending = amountWords; return addPrompt(user); }
  d.pair = list[0].pair;
  if (amountWords.length) Object.assign(d, await addAmounts(amountWords, await C.pairAt(d.pair), user));
  return addPrompt(user);
}

async function addReview(user) {
  const f = flowOf(user), d = f.d, addr = addrOf(user);
  const p = await C.pairAt(d.pair);
  const ax = BigInt(d.ax), ay = BigInt(d.ay);
  let dist;
  try { dist = buildDistribution({ strategy: d.shape, activeId: p.activeId, binsLeft: d.bins, binsRight: d.bins, amountX: ax, amountY: ay }); }
  catch { delete d.bins; return { text: `<b>Too little to fill that range.</b> Add more, or use fewer bins on each side.\n\n${(await addPrompt(user)).text}`, buttons: [BIN_CHOICES.map((n) => [String(n), `ad:b:${n}`]), [FB, FX]] }; }
  // the cap counts both sides (checked again here: prices move); a side no pool prices in ETH yet is named
  const { known, unknown } = await depositValue(p, ax, ay);
  if (known > MAX_ETH) {
    delete d.ax; delete d.ay;
    return { text: `For now one deposit is capped at ${ethAmt(MAX_ETH)}. This one is worth about ${ethAmt(known)}. Send smaller amounts.\n\n${(await addPrompt(user)).text}`, buttons: [[FB, FX]] };
  }
  const capTxt = !unknown.length ? capLine({ wei: known })
    : known > 0n ? `Worth about ${ethAmt(known)} plus the ${esc(unknown.join(' and '))}, which no Palantius pool prices in ETH yet, so the cap (${ethAmt(MAX_ETH)}) could not check that part.`
      : capLine({ wei: null }, unknown.join(' and '));
  const [hb, bx, by, gp] = await Promise.all([C.ethOf(addr), C.isWeth(p.x.a) ? 0n : C.tokenOf(p.x.a, addr), C.isWeth(p.y.a) ? 0n : C.tokenOf(p.y.a, addr), C.gasPrice()]);
  const sides = [[p.x, ax], [p.y, ay]].filter(([t, a]) => !C.isWeth(t.a) && a > 0n);
  const needs = [];
  for (const [t, a] of sides) if ((await C.allowance(t.a, addr, C.ROUTER)) < a) needs.push([t.a, a]);
  const approvals = needs.length;
  const nativePool = C.isWeth(p.x.a) || C.isWeth(p.y.a);
  const native = C.isWeth(p.x.a) ? ax : C.isWeth(p.y.a) ? ay : 0n;
  let gasCost = null;
  if ((C.isWeth(p.x.a) || bx >= ax) && (C.isWeth(p.y.a) || by >= ay) && hb >= native) {
    // the node's estimate of this very deposit (the approvals it waits on granted for the estimate only), plus theirs
    const params = liquidityParameters({ tokenX: p.x.a, tokenY: p.y.a, binStep: p.binStep, amountX: ax, amountY: ay, distribution: dist, to: addr, deadline: await C.deadline(), slippageBps: slipOf(user) });
    const est = await C.estimate({ address: C.ROUTER, abi: C.ABIS.ROUTER_ABI, functionName: nativePool ? 'addLiquidityNATIVE' : 'addLiquidity', args: [params], value: nativePool ? native : undefined, from: addr, grants: needs.map(([t]) => ({ contract: t, spender: C.ROUTER })) });
    if (!est.error) gasCost = await withApprovals(est.cost, addr, needs);
  }
  gasCost ??= gp * (ROUGH.deposit + ROUGH.depositBin * BigInt(dist.ids.length) + ROUGH.approve * BigInt(approvals));
  const lo = dist.ids[0], hi = dist.ids.at(-1);
  const full = (ax > 0n && ay > 0n ? 2 * d.bins + 1 : d.bins + 1);
  const lines = [
    `<b>Add liquidity to ${esc(pairName(p))}</b> · bin step ${p.binStep}`,
    `Deposit: <b>${amt(ax, p.x.d)} ${S_(p.x)} + ${amt(ay, p.y.d)} ${S_(p.y)}</b>`,
    `Shape: <b>${SHAPES[d.shape]}</b>, ${d.bins} bin${d.bins === 1 ? '' : 's'} each side`,
    `Range: <b>${fmtPrice(priceAt(p, lo))} to ${fmtPrice(priceAt(p, hi))}</b> ${per(p)}`,
    `Bins: <b>${dist.ids.length}</b>${dist.ids.length < full ? ' (bins too small to get anything are left out)' : ''}`,
    `Price now: ${fmtPrice(priceAt(p, p.activeId))} ${per(p)}`,
    `Slippage: ${slipOf(user) / 100}%. The deposit fails rather than land more than 5 bins from this price.`,
    `Gas: about ${ethAmt(gasCost)}${approvals ? `, with ${approvals === 1 ? 'a first transaction that approves' : 'two first transactions that approve'} exactly these amounts` : ''}`,
    capTxt,
    '',
    `Wallet: ${ethAmt(hb)}${C.isWeth(p.x.a) ? '' : ` · ${amt(bx, p.x.d)} ${S_(p.x)}`}${C.isWeth(p.y.a) ? '' : ` · ${amt(by, p.y.d)} ${S_(p.y)}`}`,
  ];
  const short = [];
  if (!C.isWeth(p.x.a) && bx < ax) short.push(`${amt(ax - bx, p.x.d)} ${S_(p.x)}`);
  if (!C.isWeth(p.y.a) && by < ay) short.push(`${amt(ay - by, p.y.d)} ${S_(p.y)}`);
  if (hb < native + gasCost) short.push(ethAmt(native + gasCost - hb));
  if (short.length) {
    lines.push('', `<b>Not enough in the wallet.</b> Send at least ${short.join(' and ')} more on Robinhood Chain to <code>${addr}</code>, then tap Check again.`);
    return { text: lines.join('\n'), buttons: [[['Check again', 'ad:r']], [FB, FX]] };
  }
  lines.push('', expiresLine());
  const id = propose(user, 'add', { pair: p.pair, ax: d.ax, ay: d.ay, shape: d.shape, bins: d.bins, activeId: p.activeId });
  return { text: lines.join('\n'), buttons: [confirmRow(id, 'Confirm deposit'), [FB]] };
}

/* ================================================================== positions and remove */
function posBlock(x, ps) {
  const p = x.p;
  const valY = x.sy + ((x.sx * getPriceFromId128(x.activeId, p.binStep)) >> 128n);
  const vh = C.spotEth(p.y.a, valY, ps);
  return `<b>${esc(pairName(p))}</b> · bin step ${p.binStep} · ${x.inRange ? 'In range' : 'Out of range'}
Range: ${fmtPrice(priceAt(p, x.lo))} to ${fmtPrice(priceAt(p, x.hi))} ${per(p)} (${x.bins.length} bin${x.bins.length === 1 ? '' : 's'})
Price now: ${fmtPrice(priceAt(p, x.activeId))}
Holds: ${amt(x.sx, p.x.d)} ${S_(p.x)} + ${amt(x.sy, p.y.d)} ${S_(p.y)}
Value: ${amt(valY, p.y.d)} ${S_(p.y)}${vh !== null && !C.isWeth(p.y.a) ? ` (about ${ethAmt(vh)})` : ''}`;
}
async function viewPositions(user) {
  const addr = addrOf(user);
  const [list, ps] = await Promise.all([C.positionsOf(addr, S.user(user)?.pos), C.allPairs()]);
  if (!list.length) return { text: '<b>Your positions</b>\nNo liquidity yet. Tap Add liquidity to put some in a pool, in your own shape.', buttons: [[['Add liquidity', 'm:add'], ['Pools', 'm:pools']], [BACK]] };
  const kb = rows(list.map((x) => [`Remove ${pairShort(x.p)}`, `rm:p:${x.p.pair}`]), 2);
  kb.push([['Add liquidity', 'm:add'], ['Refresh', 'm:pos'], BACK]);
  const foot = S.user(user)?.alerts ? 'Range alerts are on.' : 'Turn on /alerts for a message when one leaves its range.';
  return { text: `<b>Your positions</b>\n\n${list.map((x) => posBlock(x, ps)).join('\n\n')}\n\n${foot}`, buttons: kb };
}
async function removeList(user) {
  const list = await C.positionsOf(addrOf(user), S.user(user)?.pos);
  if (!list.length) return { text: '<b>Remove liquidity</b>\nYou have no liquidity in any pool.', buttons: [[['Add liquidity', 'm:add'], BACK]] };
  return { text: '<b>Remove liquidity</b>\nWhich pool?', buttons: [...rows(list.map((x) => [pairShort(x.p), `rm:p:${x.p.pair}`]), 2), [BACK]] };
}
async function removePick(user, pair) {
  const [list, ps] = await Promise.all([C.positionsOf(addrOf(user), S.user(user)?.pos), C.allPairs()]);
  const x = list.find((y) => y.p.pair === getAddress(pair));
  if (!x) return { text: 'You have no liquidity in this pool.', buttons: [[['Positions', 'm:pos'], BACK]] };
  return { text: `<b>Remove liquidity</b>\n\n${posBlock(x, ps)}\n\nHow much of it?`, buttons: [[['25%', `rm:x:${x.p.pair}:25`], ['50%', `rm:x:${x.p.pair}:50`], ['100%', `rm:x:${x.p.pair}:100`]], [['Positions', 'm:pos'], BACK]] };
}
/** the ids, share amounts and expected token amounts for taking `pctOut` percent of a position */
function removalPlan(x, pctOut) {
  const k = BigInt(pctOut);
  const take = x.bins.map((b) => ({ b, amount: pctOut >= 100 ? b.balance : (b.balance * k) / 100n })).filter((t) => t.amount > 0n);
  const ex = take.reduce((s, t) => s + (t.b.amountX * t.amount) / t.b.balance, 0n);
  const ey = take.reduce((s, t) => s + (t.b.amountY * t.amount) / t.b.balance, 0n);
  return { ids: take.map((t) => BigInt(t.b.id)), amounts: take.map((t) => t.amount), ex, ey };
}
async function prepareRemove(user, pair, pctOut) {
  if (![25, 50, 100].includes(pctOut)) throw C.plain('Remove 25%, 50% or 100%.');
  const addr = addrOf(user);
  const list = await C.positionsOf(addr, S.user(user)?.pos);
  const x = list.find((y) => y.p.pair === getAddress(pair));
  if (!x) return { text: 'You have no liquidity in this pool.', buttons: [[['Positions', 'm:pos'], BACK]] };
  const p = x.p, plan = removalPlan(x, pctOut);
  if (!plan.ids.length) throw C.plain('That share is too small to take anything out. Remove 100%.');
  const slip = slipOf(user);
  const [approved, hb, gp] = await Promise.all([C.sharesApproved(p.pair, addr), C.ethOf(addr), C.gasPrice()]);
  // the node's estimate of this removal (before the router's permission for the shares, with it granted for the estimate)
  const minX = withSlippage(plan.ex, slip), minY = withSlippage(plan.ey, slip);
  const est = await C.estimate({ ...C.removeArgs({ x: p.x, y: p.y, binStep: p.binStep, ids: plan.ids, amounts: plan.amounts, minX, minY }, addr, await C.deadline()), from: addr, grants: approved ? [] : [{ contract: p.pair, spender: C.ROUTER, value: 1n }] });
  let gasCost = null;
  if (!est.error) {
    gasCost = est.cost;
    if (!approved) { const a = await C.estimate({ ...C.sharesApproveArgs(p.pair), from: addr }); gasCost = a.error ? null : gasCost + a.cost; }
  }
  gasCost ??= gp * (ROUGH.remove + ROUGH.removeBin * BigInt(plan.ids.length) + (approved ? 0n : ROUGH.approve));
  const lines = [
    `<b>Remove ${pctOut}% of your liquidity</b> from ${esc(pairName(p))} · bin step ${p.binStep}`,
    `You get about <b>${amt(plan.ex, p.x.d)} ${S_(p.x)} + ${amt(plan.ey, p.y.d)} ${S_(p.y)}</b>`,
    `Minimum: ${amt(minX, p.x.d)} ${S_(p.x)} + ${amt(minY, p.y.d)} ${S_(p.y)} (${slip / 100}% slippage)`,
    `From ${plan.ids.length} bin${plan.ids.length === 1 ? '' : 's'}, ${fmtPrice(priceAt(p, x.lo))} to ${fmtPrice(priceAt(p, x.hi))} ${per(p)}`,
    `Gas: about ${ethAmt(gasCost)}${approved ? '' : ', with a first transaction that lets the router move your pool shares'}`,
  ];
  if (hb < gasCost) {
    lines.push('', `<b>Not enough ETH for gas.</b> Send at least ${ethAmt(gasCost - hb)} more ETH on Robinhood Chain to <code>${addr}</code>.`);
    return { text: lines.join('\n'), buttons: [[['Wallet', 'm:wallet'], BACK]] };
  }
  lines.push('', expiresLine());
  const id = propose(user, 'remove', { pair: p.pair, pct: pctOut });
  return { text: lines.join('\n'), buttons: [confirmRow(id, 'Confirm remove')] };
}

/* ================================================================== create a pool */
const CR_STEPS = ['token', 'quote', 'step', 'price'];
const crNext = (d) => (!d.x ? 'token' : !d.y ? 'quote' : !d.binStep ? 'step' : !d.price ? 'price' : 'review');
const crHead = (s) => `<b>Create a pool</b> · step ${CR_STEPS.indexOf(s) + 1} of 4\n`;
const presetLabel = (p) => `${p.binStep} · ${feeTxt(p.baseFee)}`;
async function createPrompt(user) {
  const f = flowOf(user), d = f.d, step = crNext(d);
  if (step === 'token') return { text: `${crHead(step)}Which token gets a pool? Type its symbol, like TSLA, or paste its address.\n\nOr all at once:\n<code>/create TSLA WETH 25 0.24</code>\n(token, quote asset, bin step, starting price)`, buttons: [[FX]] };
  if (step === 'quote') {
    const qs = C.QUOTES.filter((q) => q.a !== d.x.a);
    return { text: `${crHead(step)}Token: <b>${S_(d.x)}</b>\n\nWhich quote asset prices it?`, buttons: [qs.map((q) => [sym(q), `cr:q:${q.a}`]), [FB, FX]] };
  }
  if (step === 'step') {
    return {
      text: `${crHead(step)}<b>${S_(d.x)} / ${S_(d.y)}</b>\n\nWhich bin step? It is how far apart the bins are, in basis points (25 = 0.25%). Wider steps suit tokens that move more, and charge a higher base fee (shown on each button).`,
      buttons: [...rows(C.PRESETS.filter((p) => p.isOpen).map((p) => [presetLabel(p), `cr:b:${p.binStep}`]), 3), [FB, FX]],
    };
  }
  if (step === 'price') return { text: `${crHead(step)}<b>${S_(d.x)} / ${S_(d.y)}</b> · bin step ${d.binStep}\n\nThe starting price: how many ${S_(d.y)} for 1 ${S_(d.x)}? Type a number, like ${C.isWeth(d.y.a) ? '0.24' : '350'}.`, buttons: [[FB, FX]] };
  return createReview(user);
}
function checkPrice(s) {
  const t = String(s || '').trim().replace(/,/g, '');
  if (!/^(\d+(\.\d*)?|\.\d+)(e-?\d+)?$/i.test(t) || !(Number(t) > 0)) throw C.plain(`"${esc(s)}" is not a price. Type a number above zero, like 0.24 or 350.`);
  return t;
}
async function setCreateField(d, step, v) {
  if (step === 'token') { d.x = await findToken(v); return; }
  if (step === 'quote') {
    const t = await findToken(v);
    if (!C.QUOTES.some((q) => q.a === t.a)) throw C.plain(`A pool is priced in one of ${C.QUOTES.map((q) => sym(q)).join(', ')}.`);
    if (t.a === d.x.a) throw C.plain('Pick a quote asset other than the token itself.');
    d.y = t; return;
  }
  if (step === 'step') {
    const n = Number(String(v).trim());
    if (!C.PRESETS.some((p) => p.isOpen && p.binStep === n)) throw C.plain(`Pick one of the bin steps: ${C.PRESETS.filter((p) => p.isOpen).map((p) => p.binStep).join(', ')}.`);
    d.binStep = n; return;
  }
  if (step === 'price') d.price = checkPrice(v);
}
async function createInput(user, text) {
  const f = flowOf(user);
  f.exp = Date.now() + 30 * 60e3;
  const step = crNext(f.d);
  if (step !== 'review') await setCreateField(f.d, step, text);
  return createPrompt(user);
}
async function createCommand(user, args) {
  const f = startFlow(user, 'create');
  for (const w of args.slice(0, 4)) await setCreateField(f.d, crNext(f.d), w);
  return createPrompt(user);
}
async function createReview(user) {
  const f = flowOf(user), d = f.d, addr = addrOf(user);
  const x = d.x, y = d.y, bs = d.binStep;
  const existing = await C.pairFor(x.a, y.a, bs);
  if (existing) { flows.delete(user); return { text: `<b>${S_(x)} / ${S_(y)} already exists at bin step ${bs}.</b> A pair opens only once at each bin step. Add liquidity to it, or pick another bin step.`, buttons: [[['Pool card', `p:${existing}`], ['Add liquidity', `ad:p:${existing}`]], [BACK]] }; }
  const [open, isQuote] = await Promise.all([C.openBinSteps(), C.isQuoteAsset(y.a)]);
  if (!open.includes(bs)) { delete d.binStep; return { text: `Bin step ${bs} is not open for new pools right now. Pick another.`, buttons: [[FB, FX]] }; }
  if (!isQuote) throw C.plain(`${S_(y)} is not a quote asset on Palantius.`);
  let id;
  try { id = idFromPrice(d.price, bs, x.d, y.d); } catch { delete d.price; return { text: 'That price is outside the range a pool can hold. Type another.', buttons: [[FB, FX]] }; }
  const p = { binStep: bs, x, y };
  const preset = C.PRESETS.find((q) => q.binStep === bs);
  const [est, hb] = await Promise.all([C.estimate({ ...C.createArgs(x.a, y.a, id, bs), from: addr }), C.ethOf(addr)]);
  const lines = [
    `<b>Create ${S_(x)} / ${S_(y)}</b>`,
    `Bin step: ${bs} (bins ${(bs / 100).toFixed(2)}% apart), base fee ${feeTxt(preset.baseFee)} plus a part that rises with volatility`,
    `You typed: ${esc(d.price)} ${per(p)}`,
    `Opening bin: ${id}, at <b>${fmtPrice(priceAt(p, id))} ${per(p)}</b>`,
    `Next bins: ${fmtPrice(priceAt(p, id - 1))} below, ${fmtPrice(priceAt(p, id + 1))} above`,
    '',
    `<b>Check this price.</b> This pair cannot be created again at bin step ${bs}, and once it opens only trades move its price.`,
    'The pool opens empty: add the first liquidity next.',
  ];
  if (est.error) {
    lines.push('', `Creating it would fail: ${esc(C.explain(est.error))}`);
    return { text: lines.join('\n'), buttons: [[FB, FX]] };
  }
  lines.push(`Gas: about ${ethAmt(est.cost)}`);
  if (hb < est.cost) {
    lines.push('', `<b>Not enough ETH for gas.</b> Send at least ${ethAmt(est.cost - hb)} more ETH on Robinhood Chain to <code>${addr}</code>, then tap Check again.`);
    return { text: lines.join('\n'), buttons: [[['Check again', 'cr:r']], [FB, FX]] };
  }
  lines.push('', expiresLine());
  const cid = propose(user, 'create', { x, y, binStep: bs, id, price: d.price });
  return { text: lines.join('\n'), buttons: [confirmRow(cid, 'Confirm create'), [FB]] };
}

/* ================================================================== alerts */
async function snapshot(user) {
  const pos = await C.positionsOf(addrOf(user), S.user(user)?.pos);
  return Object.fromEntries(pos.map((x) => [x.p.pair, x.inRange ? 'in' : 'out']));
}
async function viewAlerts(user, set) {
  if (set === true) S.upsert(user, { alerts: true, alertState: await snapshot(user) });
  if (set === false) S.upsert(user, { alerts: false });
  const on = !!S.user(user)?.alerts;
  const every = ALERT_MS >= 60e3 ? `${Math.round(ALERT_MS / 60e3)} minutes` : `${Math.round(ALERT_MS / 1000)} seconds`;
  return {
    text: `<b>Range alerts are ${on ? 'on' : 'off'}.</b>\nWhen they are on, I check your positions every ${every} and send a message when one leaves its price range (it stops earning fees) or comes back into it.`,
    buttons: [[on ? ['Turn off', 'al:off'] : ['Turn on', 'al:on'], ['Positions', 'm:pos'], BACK]],
  };
}
function alertText(x, now) {
  const p = x.p, price = fmtPrice(priceAt(p, x.activeId)), range = `${fmtPrice(priceAt(p, x.lo))} to ${fmtPrice(priceAt(p, x.hi))}`;
  if (now === 'out') return `<b>${esc(pairName(p))} left your range.</b>\nThe price is ${price} ${per(p)}, ${x.activeId < x.lo ? 'below' : 'above'} your range of ${range}. This liquidity earns no fees until the price comes back.\nChecked ${utcNow()}.`;
  return `<b>${esc(pairName(p))} is back in your range.</b>\nThe price is ${price} ${per(p)}, inside your range of ${range}. It earns fees again.\nChecked ${utcNow()}.`;
}
async function alertLoop() {
  for (;;) {
    await sleep(ALERT_MS);
    if (!MASTER || !C.LIVE) continue;
    for (const [id, u] of S.where((x) => x.alerts && x.chat)) {
      try {
        const pos = await C.positionsOf(addrOf(id), u.pos);
        const prev = S.user(id)?.alertState || {}, next = {};
        for (const x of pos) {
          const now = x.inRange ? 'in' : 'out';
          next[x.p.pair] = now;
          if (prev[x.p.pair] && prev[x.p.pair] !== now) {
            await T.send(u.chat, alertText(x, now), [[['Positions', 'm:pos'], ['Pool card', `p:${x.p.pair}`]]]);
            state.alertsSent++;
          }
        }
        if (S.user(id)?.alerts) S.upsert(id, { alertState: next });
      } catch (e) { log('alert check', e.shortMessage || e.message); }
    }
    state.alertChecks++;
  }
}

/* ================================================================== the agent (Agentic DLMM) */
// The rules and the decision are agent.mjs and js/dlmm/agent.js; this part draws the screens, reads the pools, signs the
// unsigned transactions buildTransactions() writes, and runs the watcher.
const RISK = 'Out of range earns nothing. Every action costs gas.';
const AG_STEPS = ['pools', 'amounts', 'shape', 'width', 'interval'];
const agNext = (d) => (d.picking || !d.draft.pools.length ? 'pools'
  : d.draft.pools.some((p) => p.maxX === null || p.maxY === null) ? 'amounts'
    : !d.draft.strategy ? 'shape' : d.draft.bins === null ? 'width' : !d.draft.interval ? 'interval' : 'review');
const AG_INTRO = 'The agent watches the pools you pick. When your position in one leaves its range, it takes the liquidity out and adds it back around the price, in your shape and width, up to your max amounts. In a picked pool where you hold nothing, it places up to your max amounts.';
const everyText = () => (AGENT_MS >= 60e3 ? `${Math.round(AGENT_MS / 60e3)} minute${Math.round(AGENT_MS / 60e3) === 1 ? '' : 's'}` : `${Math.round(AGENT_MS / 1000)} seconds`);
const agentOfUser = (user) => AG.agentOf(S.user(user));
const saveAgent = (user, a) => S.upsert(user, { agent: a });
const inRules = (a, pair) => a.pools.some((x) => AG.pairKey(x.pair) === AG.pairKey(pair));
const poolLabel = (pair, ps) => { const p = ps.find((q) => q.pair === getAddress(pair)); return p ? esc(pairShort(p)) : `${pair.slice(0, 8)}…`; };
const range = (p, lo, hi) => `${fmtPrice(priceAt(p, lo))} to ${fmtPrice(priceAt(p, hi))} ${per(p)}`;
const both = (p, x, y) => `${amt(x, p.x.d)} ${S_(p.x)} + ${amt(y, p.y.d)} ${S_(p.y)}`;

function agentRulesText(a, ps) {
  const pool = (x) => {
    const p = ps.find((q) => q.pair === getAddress(x.pair));
    return p ? `${esc(pairShort(p))}: at most ${both(p, BigInt(x.maxX ?? 0), BigInt(x.maxY ?? 0))}` : `${x.pair}`;
  };
  return [
    `<b>Pools</b> (${a.pools.length})`, ...a.pools.map(pool),
    `Shape: <b>${SHAPES[a.strategy] || '-'}</b>, ${a.bins} bin${a.bins === 1 ? '' : 's'} each side of the price`,
    'Trigger: out of range (the price leaves your bins)',
    `Min interval: <b>${AG.intervalText(a.interval)}</b> between actions in a pool`,
    'Slippage 0.5%. A deposit is refused if the price moves more than 5 bins. Each transaction expires after 20 minutes.',
  ].join('\n');
}
const modeText = (a) => (a.mode === 'auto'
  ? 'Mode: <b>Auto</b>. The bot signs with your bot wallet without asking each time, within these rules.'
  : 'Mode: <b>Ask me</b>. Before each action the bot sends you the plan with Confirm and Skip.');

async function agentStatus(user, note = '') {
  const a = agentOfUser(user);
  if (!AG.hasRules(a)) return agentSetup(user, note);
  const ps = await C.allPairs().catch(() => []);
  const head = `<b>Agentic DLMM</b> · ${a.on ? (a.mode === 'auto' ? 'On, Auto' : 'On, Ask me') : 'Off'}`;
  const lines = [head, ...(note ? [note] : []), '', AG_INTRO, '', agentRulesText(a, ps), '', modeText(a)];
  if (a.on) lines.push(`It checks your pools every ${everyText()}.`);
  const acted = a.pools.filter((x) => a.last[AG.pairKey(x.pair)]);
  if (acted.length) {
    lines.push('', '<b>Last actions</b>');
    for (const x of acted) {
      const t = a.last[AG.pairKey(x.pair)];
      lines.push(`${poolLabel(x.pair, ps)}: ${utcAt(t)}${t + a.interval > nowSec() ? `, next not before ${utcAt(t + a.interval)}` : ''}`);
    }
  }
  if (a.on && a.mode === 'auto' && a.fails) lines.push('', `Auto failed ${a.fails} time${a.fails === 1 ? '' : 's'} in a row${a.retryAt > Date.now() ? `; it tries again after ${utcAt(Math.ceil(a.retryAt / 1000))}` : ''}. After ${AG.MAX_FAILS} it goes back to Ask me.`);
  lines.push('', RISK);
  return {
    text: lines.join('\n'),
    buttons: [
      [['Pools', 'ag:e:pools'], ['Amounts', 'ag:e:amounts'], ['Shape', 'ag:e:shape']],
      [['Width', 'ag:e:width'], ['Interval', 'ag:e:interval']],
      [a.mode === 'auto' ? ['Switch to Ask me', 'ag:ask'] : ['Switch to Auto', 'ag:auto'], a.on ? ['Turn off', 'ag:off'] : ['Turn on', 'ag:on']],
      [['Refresh', 'ag:r'], BACK],
    ],
  };
}

/** the set-up steps: a fresh draft, or the stored rules with one part cleared (edit: true saves and shows the status) */
function agentSetup(user, note = '') {
  // picking: taps pick or drop pools until Next, so more than one pool can be picked
  startFlow(user, 'agent', { draft: { pools: [], strategy: null, bins: null, interval: null }, note, picking: true });
  return agentPrompt(user);
}
function agentEdit(user, part) {
  const a = agentOfUser(user);
  if (!AG.hasRules(a)) return agentSetup(user);
  const draft = { pools: a.pools.map((p) => ({ ...p })), strategy: a.strategy, bins: a.bins, interval: a.interval };
  if (part === 'amounts') for (const p of draft.pools) { p.maxX = null; p.maxY = null; }
  if (part === 'shape') draft.strategy = null;
  if (part === 'width') draft.bins = null;
  if (part === 'interval') draft.interval = null;
  startFlow(user, 'agent', { draft, edit: true, picking: part === 'pools' });
  return agentPrompt(user);
}
async function agentPrompt(user) {
  const f = flowOf(user), d = f.d, step = agNext(d);
  const head = d.edit ? '<b>Agent</b> · edit your rules\n' : `<b>Agent</b> · step ${AG_STEPS.indexOf(step) + 1} of 5\n`;
  const intro = !d.edit && step === 'pools' ? `${d.note ? `${d.note}\n\n` : ''}${AG_INTRO}\n\n` : '';
  if (step === 'pools') {
    const ps = await C.allPairs();
    if (!ps.length) { flows.delete(user); return { text: '<b>Agent</b>\nThere are no pools yet. /create opens the first one.', buttons: [[BACK]] }; }
    const picked = new Set(d.draft.pools.map((p) => getAddress(p.pair)));
    const first = d.choices ? d.choices.map((a) => ps.find((p) => p.pair === a)).filter(Boolean) : byLiquidity(ps, ps);
    const shown = [...new Map([...[...picked].map((a) => ps.find((p) => p.pair === a)).filter(Boolean), ...first].map((p) => [p.pair, p])).values()].slice(0, 16);
    const names = d.draft.pools.map((p) => poolLabel(p.pair, ps));
    return {
      text: `${head}${intro}Which pools may the agent act on? Tap a pool to pick it or drop it (up to ${AG.MAX_POOLS}), then Next. Or type a pair like ETH/USDG.\n\nPicked: ${names.length ? names.join(', ') : 'none yet'}`,
      buttons: [...rows(shown.map((p) => [`${picked.has(p.pair) ? '[x] ' : ''}${pairShort(p)}`, `ag:t:${p.pair}`]), 2), [['Next', 'ag:n'], FX]],
    };
  }
  if (step === 'amounts') {
    const todo = d.draft.pools.filter((p) => p.maxX === null || p.maxY === null);
    const p = await C.pairAt(todo[0].pair);
    const n = d.draft.pools.length - todo.length + 1;
    return {
      text: `${head}<b>${esc(pairName(p))}</b> · bin step ${p.binStep}${d.draft.pools.length > 1 ? ` (pool ${n} of ${d.draft.pools.length})` : ''}\nPrice: ${fmtPrice(p.price)} ${per(p)}\n\nMax amounts: the most the agent may add to this pool in one action. Reply like <code>0.1 ${S_(p.x)} 150 ${S_(p.y)}</code>, or one side, like <code>150 ${S_(p.y)}</code>.\nA replace takes out all of your liquidity in this pool and adds back at most these amounts; the rest stays in your wallet.\nCap: worth at most ${ethAmt(MAX_ETH)} in all.`,
      buttons: [[FB, FX]],
    };
  }
  if (step === 'shape') {
    return { text: `${head}Which shape does the agent use?\nSpot: the same in every bin.\nCurve: most near the price, less toward the edges.\nBid-Ask: most at the edges, least at the price.`, buttons: [[['Spot', 'ag:s:spot'], ['Curve', 'ag:s:curve'], ['Bid-Ask', 'ag:s:bidask']], [FB, FX]] };
  }
  if (step === 'width') {
    return { text: `${head}Shape: ${SHAPES[d.draft.strategy]}\n\nHow many bins on each side of the price? Tap one, or type a number from 0 to ${AG.MAX_BINS_PER_SIDE}. A narrow range leaves its bins sooner, so the agent acts more often.`, buttons: [AG.WIDTHS.map((n) => [String(n), `ag:w:${n}`]), [FB, FX]] };
  }
  if (step === 'interval') {
    return {
      text: `${head}The min interval: the shortest time between two actions of the agent in one pool. Tap one, or type one like 90s, 30m or 2h (at least 60 seconds). The default is 1 hour.`,
      buttons: [AG.INTERVALS.map((s) => [AG.intervalText(s), `ag:i:${s}`]), [FB, FX]],
    };
  }
  // review: an edit is saved at once; a new set of rules is shown once more before it is turned on
  if (d.edit) {
    const a = { ...agentOfUser(user), ...d.draft };
    AG.checkRules(a);
    saveAgent(user, a);
    flows.delete(user);
    return agentStatus(user, 'Rules saved.');
  }
  const ps = await C.allPairs().catch(() => []);
  const a = { ...agentOfUser(user), ...d.draft, mode: 'ask' };
  return {
    text: `<b>Agent</b> · review\n\n${agentRulesText(a, ps)}\n\n${modeText(a)} Auto, where the bot signs without asking, is a separate opt-in: /agent auto.\n\n${RISK}`,
    buttons: [[['Turn on', 'ag:go']], [FB, FX]],
  };
}
async function agentInput(user, text) {
  const f = flowOf(user), d = f.d;
  f.exp = Date.now() + 30 * 60e3;
  const step = agNext(d);
  if (step === 'pools') {
    const list = await findPools(text);
    if (!list.length) throw noPool(text);
    if (list.length > 1) { d.choices = list.map((p) => p.pair); return agentPrompt(user); }
    delete d.choices;
    if (!d.draft.pools.some((p) => getAddress(p.pair) === list[0].pair)) d.draft.pools = AG.togglePool(d.draft.pools, list[0].pair);
  } else if (step === 'amounts') {
    const x = d.draft.pools.find((p) => p.maxX === null || p.maxY === null);
    Object.assign(x, await agentMaxAmounts(user, text.trim().split(/\s+/), await C.pairAt(x.pair)));
  } else if (step === 'shape') {
    const s = shapeOf(text);
    if (!s) throw C.plain('Spot, Curve or Bid-Ask? Tap a button.');
    d.draft.strategy = s;
  } else if (step === 'width') d.draft.bins = AG.parseWidth(text);
  else if (step === 'interval') d.draft.interval = AG.parseInterval(text);
  return agentPrompt(user);
}
/** "0.1 ETH 150 USDG" -> { maxX, maxY } (raw units), checked against the cap */
async function agentMaxAmounts(user, words, p) {
  if (words.some((w) => /%$|^(all|max)$/i.test(w))) throw C.plain(`Type fixed amounts, like <code>0.1 ${S_(p.x)} 150 ${S_(p.y)}</code>. Max amounts are not a share of your balance.`);
  const { ax, ay } = await parseAddAmounts(words, p, addrOf(user));
  const cap = AG.capProblem(await depositValue(p, ax, ay), MAX_ETH);
  if (cap?.over) throw C.plain(`For now the agent's max amounts for one pool are capped at ${ethAmt(MAX_ETH)}, like any deposit. These are worth about ${ethAmt(cap.over)}. Type smaller amounts.`);
  if (cap?.unknown) throw C.plain(`No Palantius pool prices ${esc(cap.unknown.join(' and '))} in ETH yet, so these amounts cannot be checked against the cap of ${ethAmt(MAX_ETH)}. Pick another pool.`);
  return { maxX: ax.toString(), maxY: ay.toString() };
}
function agentBack(user, d) {
  if (d.edit) { flows.delete(user); return agentStatus(user); }
  const step = agNext(d);
  if (step === 'amounts') d.picking = true;
  else if (step === 'shape') { const x = d.draft.pools.at(-1); x.maxX = null; x.maxY = null; }
  else if (step === 'width') d.draft.strategy = null;
  else if (step === 'interval') d.draft.bins = null;
  else if (step === 'review') d.draft.interval = null;
  return agentPrompt(user);
}

function agentOptIn(user) {
  const a = agentOfUser(user);
  if (!AG.hasRules(a)) return agentSetup(user, 'Set up your rules first. Auto comes after that.');
  return {
    text: `<b>Turn on Auto?</b>
In Auto the bot will sign with your bot wallet without asking each time. Within your rules it:
1. takes out your liquidity in a picked pool once the price leaves its range, and adds it back around the price, up to your max amounts (the rest stays in your wallet);
2. places up to your max amounts in a picked pool where you hold no liquidity.
It acts at most once every ${AG.intervalText(a.interval)} in each pool, and never in a pool you did not pick or above your max amounts. If ${AG.MAX_FAILS} actions in a row fail, it goes back to Ask me and tells you.

${RISK}

You can turn it off any time with /agent off.`,
    buttons: [[['Turn on Auto', 'ag:yes'], ['Keep Ask me', 'ag:r']]],
  };
}

/** one pool, read fresh for a plan: the position, and for a place what the wallet can spend (ETH keeps its gas) */
async function agentView(user, pair) {
  const addr = addrOf(user);
  const { p, bins } = await C.positionIn(addr, pair, S.user(user)?.pos?.[getAddress(pair)]);
  if (bins.length) return { p, bins };
  const gp = await C.gasPrice();
  const can = async (t) => {
    if (!C.isWeth(t.a)) return C.tokenOf(t.a, addr);
    const b = await C.ethOf(addr), r = gasReserve(gp);
    return b > r ? b - r : 0n;
  };
  const [x, y] = await Promise.all([can(p.x), can(p.y)]);
  return { p, bins, balances: { x, y } };
}
const SEL = {
  approve: fn('ERC20', 'approve').selector, shares: fn('LBPair', 'approveForAll').selector,
  remove: [fn('LBRouter', 'removeLiquidity').selector, fn('LBRouter', 'removeLiquidityNATIVE').selector],
  add: [fn('LBRouter', 'addLiquidity').selector, fn('LBRouter', 'addLiquidityNATIVE').selector],
};
const txKind = (tx) => { const s = tx.data.slice(0, 10); return s === SEL.approve ? 'approve' : s === SEL.shares ? 'shares' : SEL.remove.includes(s) ? 'remove' : SEL.add.includes(s) ? 'add' : 'other'; };
const TX_LABEL = { approve: 'Approval', shares: 'Share approval', remove: 'Removal', add: 'Deposit', other: 'Transaction' };
/** buildTransactions() for a plan, with the wallet's allowances read now and the chain's clock for the deadline */
async function agentTxs(addr, plan, p) {
  const [ax, ay, shares, now] = await Promise.all([
    C.isWeth(p.x.a) ? 0n : C.allowance(p.x.a, addr, C.ROUTER),
    C.isWeth(p.y.a) ? 0n : C.allowance(p.y.a, addr, C.ROUTER),
    plan.remove ? C.sharesApproved(p.pair, addr) : true,
    C.chainNow(),
  ]);
  return buildTransactions({ pool: AG.lensPool(p), owner: addr, router: C.ROUTER, wnative: C.WETH, remove: plan.remove, add: plan.add, slippageBps: plan.rule.slippageBps, idSlippage: plan.rule.idSlippage, allowanceX: ax, allowanceY: ay, approvedForAll: shares, now, strategy: plan.rule.strategy });
}
/** a rough gas size for the transactions (ROUGH: 1.5x to 2x what a fork measured), for the plan and the ETH check */
function agentGas(txs, plan) {
  let g = 0n;
  for (const tx of txs) {
    const k = txKind(tx);
    g += k === 'remove' ? ROUGH.remove + ROUGH.removeBin * BigInt(plan.remove.ids.length) : k === 'add' ? ROUGH.deposit + ROUGH.depositBin * BigInt(plan.add.distribution.ids.length) : ROUGH.approve;
  }
  return g;
}
const nativeIn = (plan, p) => (plan.remove ? 0n : C.isWeth(p.x.a) ? BigInt(plan.add.amountX) : C.isWeth(p.y.a) ? BigInt(plan.add.amountY) : 0n);

/** the plan in sentences (a plan, a report) */
function planLines(plan, p) {
  const st = plan.status, add = plan.add, ids = add.distribution.ids;
  const where = `${SHAPES[plan.rule.strategy]} over ${ids.length} bin${ids.length === 1 ? '' : 's'}, ${range(p, Math.min(...ids), Math.max(...ids))}`;
  if (plan.action === 'replace') {
    const r = plan.remove;
    return [
      `Your position is out of range: the price is ${fmtPrice(priceAt(p, st.activeId))} ${per(p)}, ${st.side} your range of ${range(p, st.lo, st.hi)} (${st.distance} bin${st.distance === 1 ? '' : 's'} away).`,
      '', '<b>Plan: replace</b>',
      `1. Take out all of your liquidity from ${r.ids.length} bin${r.ids.length === 1 ? '' : 's'}: about ${both(p, r.expectedX, r.expectedY)}.`,
      `2. Add back ${both(p, add.amountX, add.amountY)} as ${where}.`,
      ...(add.amountX < r.expectedX || add.amountY < r.expectedY ? ['What is not added back stays in your wallet.'] : []),
    ];
  }
  return [
    `You hold no liquidity in this pool. The price is ${fmtPrice(priceAt(p, st.activeId))} ${per(p)}.`,
    '', '<b>Plan: place</b>',
    `Add ${both(p, add.amountX, add.amountY)} as ${where}.`,
  ];
}
function holdText(plan) {
  if (plan.status.hasPosition && plan.status.inRange) return 'your position is in range again.';
  if (plan.nextActionAt) return `the min interval has not passed yet (next action after ${utcAt(plan.nextActionAt)}).`;
  if (plan.status.hasPosition) return 'what the removal would return cannot be added back within your rules, so nothing is taken out.';
  return 'there is nothing to place within your max amounts and your wallet.';
}

/** Ask me: the plan, with Confirm (a fresh read and the plan again) and Skip */
async function agentAsk(user, plan, p) {
  const u = S.user(user), a = AG.agentOf(u), addr = addrOf(user);
  const rule = a.pools.find((x) => AG.pairKey(x.pair) === AG.pairKey(p.pair));
  const [v, txs, gp] = await Promise.all([depositValue(p, BigInt(plan.add.amountX), BigInt(plan.add.amountY)), agentTxs(addr, plan, p), C.gasPrice()]);
  const cap = AG.capProblem(v, MAX_ETH);
  const lines = [`<b>Agent plan for ${esc(pairName(p))}</b> · bin step ${p.binStep}`, ...planLines(plan, p),
    `Your max for this pool: ${both(p, BigInt(rule.maxX), BigInt(rule.maxY))}.`];
  if (cap) {
    lines.push('', cap.over ? `<b>Not sent:</b> this deposit is worth about ${ethAmt(cap.over)}, over the cap of ${ethAmt(MAX_ETH)}. Lower the max amounts in /agent.` : `<b>Not sent:</b> no Palantius pool prices ${esc(cap.unknown.join(' and '))} in ETH yet, so the cap cannot be checked.`);
    await T.send(u.chat, lines.join('\n'), [[['Agent', 'ag:st']]]);
    return;
  }
  lines.push(`Worth about ${ethAmt(v.known)} (cap ${ethAmt(MAX_ETH)}).`,
    `Gas: roughly ${ethAmt(agentGas(txs, plan) * gp)}, in ${txs.length} transaction${txs.length === 1 ? '' : 's'}.`,
    '', RISK, '',
    `On Confirm the bot reads the pool again and acts only if the plan still says ${plan.action}. This plan expires in ${Math.round(AGENT_CONFIRM_MS / 60e3)} minutes.`);
  const id = propose(user, 'agent', { pair: p.pair, action: plan.action }, AGENT_CONFIRM_MS);
  await T.send(u.chat, lines.join('\n'), [[[`Confirm ${plan.action}`, `ok:${id}`], ['Skip', `ag:k:${id}`]]]);
  state.agentPlansSent++;
}

/** sign and send a plan with the user's bot wallet: the cap and the ETH for gas first, then each transaction in order */
async function agentAct(user, plan, p, step = async () => {}) {
  const key = keyOf(user), addr = addrOf(user);
  if (!inRules(agentOfUser(user), p.pair)) throw C.plain('This pool is not in your agent rules. Nothing was sent.');
  const add = plan.add;
  const cap = AG.capProblem(await depositValue(p, BigInt(add.amountX), BigInt(add.amountY)), MAX_ETH);
  if (cap) {
    throw Object.assign(C.plain(cap.over
      ? `The deposit would be worth about ${ethAmt(cap.over)}, over the cap of ${ethAmt(MAX_ETH)}. Nothing was sent. Lower the max amounts in /agent.`
      : `No Palantius pool prices ${esc(cap.unknown.join(' and '))} in ETH yet, so the cap cannot be checked. Nothing was sent.`), { blocked: true });
  }
  const txs = await agentTxs(addr, plan, p);
  const [hb, gp] = await Promise.all([C.ethOf(addr), C.gasPrice()]);
  const need = agentGas(txs, plan) * gp + nativeIn(plan, p);
  if (hb < need) throw C.plain(`Not enough ETH for gas: the wallet holds ${ethAmt(hb)} and this needs about ${ethAmt(need)}. Nothing was sent. Send ETH on Robinhood Chain to <code>${addr}</code>.`);
  const sent = [];
  for (const [i, tx] of txs.entries()) {
    const kind = txKind(tx);
    await step(`${TX_LABEL[kind]} (${i + 1} of ${txs.length})…`);
    try { const r = await C.sendTx(key, tx); sent.push({ kind, hash: r.hash, rc: r.rc }); }
    catch (e) { e.sent = sent; e.kind = kind; throw e; }
  }
  const added = C.binTotals(sent.find((s) => s.kind === 'add').rc, p.pair, 'DepositedToBins');
  const rem = sent.find((s) => s.kind === 'remove');
  const removed = rem ? C.binTotals(rem.rc, p.pair, 'WithdrawnFromBins') : null;
  const ids = added.ids.length ? added.ids : add.distribution.ids;
  forget(user, p.pair);
  remember(user, p.pair, ids);
  state.agentActions++;
  return { sent, added, removed, ids };
}
const txLinks = (sent) => sent.map((s) => txLink(s.hash, TX_LABEL[s.kind])).join(' · ');
function agentDoneText(user, r, plan, p) {
  const a = agentOfUser(user);
  const lines = [`<b>Agent: ${plan.action === 'replace' ? 'replaced' : 'placed'} liquidity in ${esc(pairName(p))}</b> · bin step ${p.binStep}`];
  if (r.removed) lines.push(`The price had left your range (${plan.status.side} it). Took out ${both(p, r.removed.x, r.removed.y)} from ${plan.remove.ids.length} bin${plan.remove.ids.length === 1 ? '' : 's'}.`);
  lines.push(`Added ${both(p, r.added.x, r.added.y)} as ${SHAPES[plan.rule.strategy]} in ${r.ids.length} bin${r.ids.length === 1 ? '' : 's'}, ${range(p, Math.min(...r.ids), Math.max(...r.ids))}.${r.removed ? ' What was not added back stays in your wallet.' : ''}`,
    `Next action in this pool: not before ${utcAt(nowSec() + a.interval)}.`,
    `Transactions: ${txLinks(r.sent)}`);
  if (a.mode === 'auto') lines.push('', 'Mode: Auto. /agent off turns it off.');
  return { text: lines.join('\n'), buttons: [[['Agent', 'ag:st'], ['Positions', 'm:pos']]] };
}
function agentFailText(e, plan, p) {
  const lines = [`<b>Agent: the ${plan.action} in ${esc(pairName(p))} did not complete</b>`, errText(e)];
  if (e.sent?.length) lines.push(`Sent before it stopped: ${txLinks(e.sent)}.${e.sent.some((s) => s.kind === 'remove') ? ' The removal landed, so its tokens are in your wallet.' : ''}`);
  if (e.hash) lines.push(txLink(e.hash, 'The transaction that failed'));
  return lines;
}

// the messages of a pass never stop it: a Telegram error is logged, and the store already holds what happened
const told = (what, fn) => async (...a) => { try { await fn(...a); } catch (e) { log(`agent ${what} message`, e.shortMessage || e.message); } };
const AGENT_DEPS = {
  user: (id) => S.user(id),
  save: (id, a) => saveAgent(id, a),
  read: (id, pair) => agentView(id, pair),
  ask: told('plan', (id, plan, p) => agentAsk(id, plan, p)),
  act: (id, plan, p) => agentAct(id, plan, p),
  done: told('report', async (id, r, plan, p) => { const o = agentDoneText(id, r, plan, p); await T.send(S.user(id).chat, o.text, o.buttons); }),
  failed: told('failure', async (id, e, plan, p, f) => {
    state.agentFailures++;
    if (!e.plain) log('agent action', e.shortMessage || e.message);
    const lines = agentFailText(e, plan, p);
    const mins = Math.max(1, Math.round(f.waitMs / 60e3));
    lines.push('', f.switched
      ? `That is ${AG.MAX_FAILS} failures in a row, so the agent is back to <b>Ask me</b>: it sends you each plan with Confirm and Skip and signs nothing on its own. /agent shows your rules.`
      : `The agent tries again in about ${mins} minute${mins === 1 ? '' : 's'} (failure ${f.fails} of ${AG.MAX_FAILS} before it goes back to Ask me).`);
    await T.send(S.user(id).chat, lines.join('\n'), [[['Agent', 'ag:st'], ['Wallet', 'm:wallet']]]);
  }),
  blocked: told('notice', async (id, e, plan, p) => { await T.send(S.user(id).chat, `<b>Agent: no action in ${esc(pairName(p))}</b>\n${e.message}`, [[['Agent', 'ag:st']]]); }),
  nowMs: () => Date.now(),
  backoffMs: AGENT_BACKOFF_MS,
};
// a user whose pools could not be read waits longer each time (in memory; this is not an Auto failure)
const readWait = new Map();
async function agentLoop() {
  for (;;) {
    await sleep(AGENT_MS);
    if (!MASTER || !C.LIVE) continue;
    let readErrors = 0;
    for (const [id] of S.where((x) => x.agent?.on && x.chat)) {
      const w = readWait.get(id);
      if (w && w.until > Date.now()) continue;
      try {
        await locked(id, () => AG.tick(id, AGENT_DEPS));
        readWait.delete(id);
        readErrors = 0;
      } catch (e) {
        const n = (w?.n || 0) + 1;
        readWait.set(id, { n, until: Date.now() + Math.min(30 * 60e3, AGENT_MS * 2 ** n) });
        log('agent check', e.shortMessage || e.message);
        if (++readErrors >= 3) break; // the RPC is struggling: the rest wait for the next pass
      }
      await sleep(AGENT_GAP_MS);
    }
    state.agentChecks++;
  }
}


/** /agent and its buttons */
async function agentCommand(user, sub) {
  flows.delete(user);
  const a = agentOfUser(user);
  const w = String(sub || '').toLowerCase();
  if (w === 'setup' || w === 'new') return agentSetup(user);
  if (w === 'off') { saveAgent(user, AG.turnedOff(a)); return agentStatus(user, 'The agent is off. Nothing runs until you turn it on again, and the mode is back to Ask me.'); }
  if (!AG.hasRules(a)) return agentSetup(user, w && w !== 'status' ? 'Set up your rules first.' : '');
  if (w === 'on') { saveAgent(user, AG.turnedOn(a)); return agentStatus(user, `The agent is on. ${a.mode === 'auto' ? 'Auto: it signs within your rules without asking.' : 'Ask me: it sends you each plan with Confirm and Skip.'}`); }
  if (w === 'ask') { saveAgent(user, AG.withMode(a, 'ask')); return agentStatus(user, 'Ask me is on: the bot sends you each plan with Confirm and Skip.'); }
  if (w === 'auto') return agentOptIn(user);
  if (!w || w === 'status') return agentStatus(user);
  return { text: 'Use /agent, /agent status, /agent on, /agent off, /agent auto or /agent ask.', buttons: [[['Agent', 'ag:st'], BACK]] };
}
async function agentCallback(user, chat, msgId, data) {
  const [, k, v] = data.split(':');
  if (k === 'st') return { ...(await agentCommand(user, 'status')), fresh: true };
  if (k === 'r') { flows.delete(user); return agentStatus(user); }
  if (k === 'e') { flows.delete(user); return agentEdit(user, v); }
  if (k === 'on' || k === 'off' || k === 'ask' || k === 'auto') return agentCommand(user, k);
  if (k === 'yes') {
    saveAgent(user, AG.withMode(agentOfUser(user), 'auto', { optIn: true }));
    return agentStatus(user, 'Auto is on. The bot signs with your bot wallet without asking each time, within these rules. /agent off turns it off.');
  }
  if (k === 'k') {
    const p = pending.get(v);
    await T.clearButtons(chat, msgId);
    if (p && p.user === user && p.kind === 'agent') {
      pending.delete(v);
      const a = agentOfUser(user);
      saveAgent(user, { ...a, asked: { ...a.asked, [AG.pairKey(p.data.pair)]: nowSec() } });
      return { text: `Skipped. Nothing was sent. If the position is still out of range after the min interval (${AG.intervalText(a.interval)}), the agent asks again.`, buttons: [[['Agent', 'ag:st']]], fresh: true };
    }
    return { text: 'That plan is closed. Nothing was sent.', buttons: [[['Agent', 'ag:st']]], fresh: true };
  }
  const f = flowOf(user);
  if (!f || f.kind !== 'agent') return { text: 'That step is closed. Start again with /agent.', buttons: [[['Agent', 'ag:st'], BACK]] };
  f.exp = Date.now() + 30 * 60e3;
  const d = f.d;
  if (k === 't' && agNext(d) === 'pools') { d.draft.pools = AG.togglePool(d.draft.pools, getAddress(v)); return agentPrompt(user); }
  if (k === 'n') { if (!d.draft.pools.length) throw C.plain('Pick at least one pool first.'); d.picking = false; delete d.choices; return agentPrompt(user); }
  if (k === 's' && agNext(d) === 'shape' && shapeOf(v)) d.draft.strategy = shapeOf(v);
  if (k === 'w' && agNext(d) === 'width') d.draft.bins = AG.parseWidth(v);
  if (k === 'i' && agNext(d) === 'interval') d.draft.interval = AG.parseInterval(`${v}s`);
  if (k === 'go' && agNext(d) === 'review') {
    const a = AG.turnedOn({ ...agentOfUser(user), ...d.draft, mode: 'ask' });
    saveAgent(user, a);
    flows.delete(user);
    return agentStatus(user, `The agent is on in Ask me mode. It checks your pools every ${everyText()} and sends you a plan with Confirm and Skip when one needs an action.`);
  }
  return agentPrompt(user);
}

/* ================================================================== withdrawals */
async function checkDest(user, to) {
  if (!isAddress(to, { strict: false }) || /^0x0{40}$/i.test(to)) throw C.plain(`"${esc(to)}" is not a Robinhood Chain address.`);
  const dest = getAddress(to);
  if (dest === addrOf(user)) throw C.plain('That is this bot wallet itself.');
  const ps = await C.allPairs().catch(() => []);
  const known = new Set([C.FACTORY, C.ROUTER, C.QUOTER, C.LENS, C.WETH, C.MULTICALL, ...C.LISTED.map((t) => t.a), ...ps.flatMap((p) => [p.pair, p.x.a, p.y.a])]);
  if (known.has(dest)) throw C.plain('That is a contract address (a Palantius contract, a pool or a token). Sending there would lose the funds. To trade, use /swap.');
  return { dest, contract: await C.isContract(dest) };
}
const WITHDRAW_HELP = { text: '<b>Withdraw</b>\nSend ETH or tokens from your bot wallet to any address on Robinhood Chain:\n\n<code>/withdraw 0.05 ETH 0xYourAddress</code>\n<code>/withdraw all ETH 0xYourAddress</code>\n<code>/withdraw 100 USDG 0xYourAddress</code>\n\nYou see the details and a Confirm button first.', buttons: [[['Wallet', 'm:wallet'], BACK]] };
async function prepareWithdraw(user, args) {
  if (args.length !== 2 && args.length !== 3) return WITHDRAW_HELP;
  const [amtArg, symArg, to] = args.length === 2 ? [args[0], 'ETH', args[1]] : args;
  const t = await findToken(symArg, { raw: true });
  const { dest, contract } = await checkDest(user, to);
  const addr = addrOf(user);
  const all = /^(all|max)$/i.test(amtArg);
  const warn = contract ? '\nThis address is a contract. Make sure it can receive this.' : '';
  if (t.native) {
    const v = all ? null : parseAmount(amtArg, 18);
    const [bal, cost] = await Promise.all([C.ethOf(addr), C.ethTransferCost(addr, dest)]);
    if (!all && v <= 0n) throw C.plain('Enter an amount above zero.');
    if (!all && v + cost.fee > bal) throw C.plain(`The wallet holds ${ethAmt(bal)}, not enough for ${ethAmt(v)} plus gas (about ${ethAmt(cost.fee)}).`);
    if (all && bal <= cost.fee) throw C.plain(`The wallet holds ${ethAmt(bal)}, not enough to cover the gas of a transfer.`);
    const shown = all ? `all the ETH (about ${ethAmt(bal - cost.fee)})` : ethAmt(v);
    const id = propose(user, 'withdraw', { to: dest, amount: all ? 'all' : v.toString() });
    return { text: `<b>Withdraw ${shown}</b>\nTo: <code>${dest}</code>\nGas: about ${ethAmt(cost.fee)}${all ? ', taken from the amount' : ''}${warn}\n\nCheck the address: a transfer cannot be undone.\n${expiresLine()}`, buttons: [confirmRow(id, 'Confirm withdraw')] };
  }
  const bal = await C.tokenOf(t.a, addr);
  if (bal <= 0n) throw C.plain(`You hold no ${esc(t.s)}.`);
  const v = all ? bal : parseAmount(amtArg, t.d);
  if (v <= 0n) throw C.plain('Enter an amount above zero.');
  if (v > bal) throw C.plain(`You hold ${amt(bal, t.d)} ${esc(t.s)}.`);
  const id = propose(user, 'withdrawToken', { ca: t.a, to: dest, amount: v.toString(), sym: t.s, dec: t.d });
  return { text: `<b>Send ${amt(v, t.d)} ${esc(t.s)}</b>\nTo: <code>${dest}</code>\nGas is paid in ETH from the bot wallet.${warn}\n\nCheck the address: a transfer cannot be undone.\n${expiresLine()}`, buttons: [confirmRow(id, 'Confirm send')] };
}

/* ================================================================== running a confirmed action */
function remember(user, pair, ids) {
  if (!ids.length) return;
  const pos = { ...(S.user(user)?.pos || {}) };
  const cur = pos[pair];
  const lo = Math.min(...ids, ...(cur ? [cur[0]] : [])), hi = Math.max(...ids, ...(cur ? [cur[1]] : []));
  pos[pair] = [lo, hi];
  S.upsert(user, { pos });
}
function forget(user, pair) {
  const u = S.user(user) || {};
  const pos = { ...(u.pos || {}) }, st = { ...(u.alertState || {}) };
  delete pos[pair]; delete st[pair];
  S.upsert(user, { pos, alertState: st });
}
async function run(user, chat, msgId, kind, d) {
  const key = keyOf(user), addr = addrOf(user);
  const step = (t) => T.edit(chat, msgId, t);
  if (kind === 'swap') {
    const amountIn = BigInt(d.amountIn), minOut = BigInt(d.minOut), tin = d.tin, tout = d.tout;
    await step('Checking the price…');
    const q = await C.quotePath(d.route, amountIn);
    const out = q.amounts.at(-1);
    if (!(out >= minOut) || q.pairs.some((x) => x === ZERO)) throw C.plain(`The price moved: you would now get about ${amt(out, tout.d)} ${S_(tout)}, under your minimum of ${amt(minOut, tout.d)}. Nothing was swapped. Ask for a new quote.`);
    const have = tin.native ? await C.ethOf(addr) : await C.tokenOf(tin.a, addr);
    if (have < amountIn) throw C.plain(`The wallet now holds ${amt(have, tin.d)} ${S_(tin)}, less than this swap. Nothing was swapped.`);
    const r = await C.swap(key, { route: q.route, binSteps: q.binSteps, amountIn, minOut, nativeIn: !!tin.native, nativeOut: !!tout.native },
      () => step(`Letting the router take exactly this much ${S_(tin)} (1 of 2)…`), (approved) => step(`Swapping ${S_(tin)} for ${S_(tout)}${approved ? ' (2 of 2)' : ''}…`));
    return {
      text: `<b>Swapped ${amt(amountIn, tin.d)} ${S_(tin)} for ${amt(r.got, tout.d)} ${S_(tout)}</b>\n${r.approveHash ? `${txLink(r.approveHash, 'The approval')} · ${txLink(r.hash, 'the swap')}` : txLink(r.hash)}`,
      buttons: [[['Swap again', 'm:swap'], ['Wallet', 'm:wallet']]],
    };
  }
  if (kind === 'add') {
    await step('Checking the pool…');
    const p = await C.pairAt(d.pair);
    const moved = Math.abs(p.activeId - d.activeId);
    if (moved > 5) throw C.plain(`The price moved ${moved} bins since the preview. Nothing was added. Ask again.`);
    const ax = BigInt(d.ax), ay = BigInt(d.ay);
    const [hb, bx, by] = await Promise.all([C.ethOf(addr), C.isWeth(p.x.a) ? 0n : C.tokenOf(p.x.a, addr), C.isWeth(p.y.a) ? 0n : C.tokenOf(p.y.a, addr)]);
    const native = C.isWeth(p.x.a) ? ax : C.isWeth(p.y.a) ? ay : 0n;
    if ((!C.isWeth(p.x.a) && bx < ax) || (!C.isWeth(p.y.a) && by < ay) || hb <= native) throw C.plain('The wallet no longer holds enough for this deposit. Nothing was added.');
    const dist = buildDistribution({ strategy: d.shape, activeId: p.activeId, binsLeft: d.bins, binsRight: d.bins, amountX: ax, amountY: ay });
    const params = liquidityParameters({ tokenX: p.x.a, tokenY: p.y.a, binStep: p.binStep, amountX: ax, amountY: ay, distribution: dist, to: addr, deadline: await C.deadline(), slippageBps: slipOf(user) });
    const r = await C.addLiquidity(key, p.pair, params, (t) => step(`Approving exactly this much ${S_(asT(t === p.x.a ? p.x : p.y))}…`), () => step('Adding liquidity…'));
    const ids = r.ids.length ? r.ids : dist.ids;
    remember(user, p.pair, ids);
    flows.delete(user);
    const lo = Math.min(...ids), hi = Math.max(...ids);
    return {
      text: `<b>Added liquidity to ${esc(pairName(p))}</b>\n${amt(r.x, p.x.d)} ${S_(p.x)} + ${amt(r.y, p.y.d)} ${S_(p.y)} in ${ids.length} bin${ids.length === 1 ? '' : 's'}, from ${fmtPrice(priceAt(p, lo))} to ${fmtPrice(priceAt(p, hi))} ${per(p)}. Anything the bins did not take came back to the wallet.\n${txLink(r.hash)}`,
      buttons: [[['Positions', 'm:pos'], ['Pool card', `p:${p.pair}`]], [BACK]],
    };
  }
  if (kind === 'remove') {
    await step('Reading your position…');
    const list = await C.positionsOf(addr, S.user(user)?.pos);
    const x = list.find((y) => y.p.pair === d.pair);
    if (!x) throw C.plain('There is no liquidity left in this pool. Nothing was removed.');
    const p = x.p, plan = removalPlan(x, d.pct), slip = slipOf(user);
    if (!plan.ids.length) throw C.plain('That share is too small to take anything out. Nothing was removed.');
    const r = await C.removeLiquidity(key, { pair: p.pair, x: p.x, y: p.y, binStep: p.binStep, ids: plan.ids, amounts: plan.amounts, minX: withSlippage(plan.ex, slip), minY: withSlippage(plan.ey, slip) },
      () => step('Letting the router move your pool shares (1 of 2)…'), (approved) => step(`Removing ${d.pct}%${approved ? ' (2 of 2)' : ''}…`));
    if (d.pct >= 100) forget(user, p.pair);
    const ag = agentOfUser(user);
    const agentNote = d.pct >= 100 && ag.on && inRules(ag, p.pair) ? `\nThis pool is in your /agent rules, so the agent may place up to your max amounts here again after the min interval. /agent off stops it.` : '';
    return {
      text: `<b>Removed ${d.pct}%</b> of your liquidity from ${esc(pairName(p))}.\n${amt(r.x, p.x.d)} ${S_(p.x)} + ${amt(r.y, p.y.d)} ${S_(p.y)} came back to your wallet.\n${r.approveHash ? `${txLink(r.approveHash, 'The approval')} · ${txLink(r.hash, 'the removal')}` : txLink(r.hash)}${agentNote}`,
      buttons: [[['Positions', 'm:pos'], ['Wallet', 'm:wallet']]],
    };
  }
  if (kind === 'create') {
    if (await C.pairFor(d.x.a, d.y.a, d.binStep)) throw C.plain(`${S_(d.x)} / ${S_(d.y)} was opened at bin step ${d.binStep} a moment ago. Nothing was sent.`);
    await step(`Creating ${S_(d.x)} / ${S_(d.y)}…`);
    const r = await C.createPair(key, d.x.a, d.y.a, d.id, d.binStep);
    flows.delete(user);
    const p = { binStep: d.binStep, x: d.x, y: d.y };
    return {
      text: `<b>${S_(d.x)} / ${S_(d.y)} is open</b> at bin step ${d.binStep}.\nIt starts at ${fmtPrice(priceAt(p, d.id))} ${per(p)} (bin ${d.id}) and holds nothing yet. Add the first liquidity to start trading.\n\nPool: <code>${r.pair}</code>\n${poolPage(r.pair)}\n${txLink(r.hash)}`,
      buttons: [[['Add the first liquidity', `ad:p:${r.pair}`], ['Pool card', `p:${r.pair}`]], [BACK]],
    };
  }
  if (kind === 'withdraw') {
    await step('Sending…');
    const r = await C.sendEth(key, d.to, d.amount === 'all' ? null : BigInt(d.amount));
    return { text: `<b>Sent ${ethAmt(r.value)}</b> to <code>${d.to}</code>.\n${txLink(r.hash)}`, buttons: [[['Wallet', 'm:wallet'], BACK]] };
  }
  if (kind === 'withdrawToken') {
    const bal = await C.tokenOf(d.ca, addr);
    if (bal < BigInt(d.amount)) throw C.plain(`The wallet now holds ${amt(bal, d.dec)} ${esc(d.sym)}. Nothing was sent.`);
    await step('Sending…');
    const r = await C.sendToken(key, d.ca, d.to, BigInt(d.amount));
    return { text: `<b>Sent ${amt(BigInt(d.amount), d.dec)} ${esc(d.sym)}</b> to <code>${d.to}</code>.\n${txLink(r.hash)}`, buttons: [[['Wallet', 'm:wallet'], BACK]] };
  }
  if (kind === 'agent') {
    // Ask me: the user confirmed a plan; read the pool again and act only if the plan still says the same, in the rules
    const a = agentOfUser(user);
    if (!a.on) throw C.plain('The agent is off, so this plan does not run. Nothing was sent. /agent turns it on.');
    if (!inRules(a, d.pair)) throw C.plain('This pool is no longer in your agent rules. Nothing was sent.');
    await step('Reading the pool again…');
    const v = await agentView(user, d.pair);
    const plan = AG.planFor(a, v, nowSec());
    if (plan.action === 'hold') return { text: `<b>Nothing to do now</b> in ${esc(pairName(v.p))}: ${holdText(plan)} Nothing was sent.`, buttons: [[['Agent', 'ag:st'], BACK]] };
    if (plan.action !== d.action) {
      saveAgent(user, { ...a, asked: Object.fromEntries(Object.entries(a.asked).filter(([k]) => k !== AG.pairKey(d.pair))) });
      return { text: `The plan changed: it now says ${plan.action}, not ${d.action}. Nothing was sent. The agent sends you the new plan on its next check.`, buttons: [[['Agent', 'ag:st'], BACK]] };
    }
    try {
      const r = await agentAct(user, plan, v.p, step);
      saveAgent(user, AG.afterSuccess(agentOfUser(user), v.p.pair, nowSec()));
      return agentDoneText(user, r, plan, v.p);
    } catch (e) {
      if (!e.plain) log('agent confirm', e.shortMessage || e.message);
      return { text: agentFailText(e, plan, v.p).join('\n'), buttons: [[['Agent', 'ag:st'], ['Wallet', 'm:wallet']]] };
    }
  }
  if (kind === 'export') {
    const m = await T.send(chat, `Private key of <code>${addr}</code>:\n<tg-spoiler><code>${key}</code></tg-spoiler>\n\nAnyone who sees it controls the wallet. This message deletes itself in 60 seconds.`);
    setTimeout(() => T.remove(chat, m.message_id), 60e3);
    return { text: 'The key is in the next message. Import it into any wallet app that supports Robinhood Chain (chain id 4663), or keep it offline.', buttons: null };
  }
  throw C.plain('Unknown action.');
}

/** a Confirm press: the card keeps its text (buttons removed), the work reports in a new message */
async function confirm(user, chat, cardId, id) {
  await T.clearButtons(chat, cardId);
  const p = pending.get(id);
  if (!p && used.has(id)) { await T.send(chat, 'That was already confirmed. It runs only once.'); return; }
  if (!p || p.user !== user || p.exp < Date.now()) {
    if (p && p.user === user) pending.delete(id);
    await T.send(chat, p?.kind === 'agent' && p.user === user
      ? `That plan expired (a plan lasts ${Math.round(AGENT_CONFIRM_MS / 60e3)} minutes). Nothing was sent. If the position is still out of range after the min interval, the agent sends a new one.`
      : `That confirmation expired (Confirm buttons last ${ttlText()}). Nothing was sent. Ask again.`);
    return;
  }
  pending.delete(id);
  used.add(id);
  if (used.size > 5000) used.delete(used.values().next().value);
  const msg = await T.send(chat, 'Working…');
  let out;
  try { out = await run(user, chat, msg.message_id, p.kind, p.data); }
  catch (e) {
    if (!e.plain) log('run error', p.kind, e.shortMessage || e.message);
    out = { text: `${errText(e)}${e.hash ? `\n${txLink(e.hash)}` : ''}`, buttons: [[['Wallet', 'm:wallet'], BACK]] };
  }
  await T.edit(chat, msg.message_id, out.text, out.buttons);
}

/* ================================================================== commands (private chats) */
const splitCmd = (text) => {
  const t = text.trim();
  const sp = t.search(/\s/);
  const head = sp < 0 ? t : t.slice(0, sp);
  const rest = sp < 0 ? '' : t.slice(sp + 1).trim();
  const [cmd, target] = head.slice(1).split('@');
  return { cmd: '/' + cmd.toLowerCase(), target: (target || '').toLowerCase(), rest, args: rest ? rest.split(/\s+/) : [] };
};

async function command(user, chat, text) {
  const { cmd, rest, args } = splitCmd(text);
  switch (cmd) {
    case '/start': {
      const fresh = !S.user(user)?.started;
      S.upsert(user, { chat, started: true });
      const m = /^p_([0-9a-f]{40})$/i.exec(args[0] || '');
      if (!m || fresh) await sendStart(user, chat);
      if (m) return poolCard('0x' + m[1]).catch(errOut);
      return null;
    }
    case '/menu': await sendStart(user, chat); return null;
    case '/help': return { text: HELP(), buttons: MENU };
    case '/wallet': case '/balance': return viewWallet(user);
    case '/pools': return viewPools();
    case '/pool': return rest ? poolQuery(rest) : viewPools();
    case '/positions': case '/position': return viewPositions(user);
    case '/cancel': flows.delete(user); return { text: 'Stopped. Nothing was sent.', buttons: MENU };
    case '/swap': return swapCommand(user, args);
    case '/add': return addCommand(user, args);
    case '/remove': {
      flows.delete(user);
      if (!args.length) return removeList(user);
      const pctArg = args.find((w) => /^\d+(\.\d+)?%$/.test(w) || /^(all|max)$/i.test(w));
      const q = args.filter((w) => w !== pctArg).join(' ');
      const list = await findPools(q);
      if (!list.length) throw noPool(q);
      const owned = await C.positionsOf(addrOf(user), S.user(user)?.pos);
      const mine = list.filter((p) => owned.some((x) => x.p.pair === p.pair));
      if (!mine.length) return { text: 'You have no liquidity in that pool.', buttons: [[['Positions', 'm:pos'], BACK]] };
      if (mine.length > 1) return { text: '<b>Remove liquidity</b>\nYou have liquidity in more than one of those pools. Which one?', buttons: [...rows(mine.map((p) => [pairShort(p), `rm:p:${p.pair}`]), 2), [BACK]] };
      if (!pctArg) return removePick(user, mine[0].pair);
      const v = /^(all|max)$/i.test(pctArg) ? 100 : Number(pctArg.replace('%', ''));
      return prepareRemove(user, mine[0].pair, v);
    }
    case '/create': return createCommand(user, args);
    case '/alerts': case '/alert': {
      const a = (args[0] || '').toLowerCase();
      return viewAlerts(user, a === 'on' ? true : a === 'off' ? false : undefined);
    }
    case '/agent': case '/agents': return agentCommand(user, args[0]);
    case '/withdraw': case '/send': return prepareWithdraw(user, args);
    case '/export': {
      const id = propose(user, 'export', {});
      return { text: '<b>Show the private key of your bot wallet?</b>\nAnyone who sees it can take everything in the wallet. Make sure nobody can see your screen. The message deletes itself after 60 seconds, but Telegram may keep copies on your devices.', buttons: [confirmRow(id, 'Show the key')] };
    }
    case '/slippage': {
      if (!args[0]) return { text: `Your slippage is ${slipOf(user) / 100}%. Set it with /slippage 1 (from 0.1 to 10).`, buttons: null };
      const v = Number(String(args[0]).replace('%', '').replace(',', '.'));
      if (!(v >= 0.1 && v <= 10)) throw C.plain('Slippage goes from 0.1 to 10 percent.');
      S.upsert(user, { slip: Math.round(v * 100) });
      return { text: `Slippage set to ${Math.round(v * 100) / 100}%. A swap, deposit or removal fails rather than fill worse than that.`, buttons: null };
    }
    default:
      return { text: 'I did not get that. /help lists what I can do.', buttons: MENU };
  }
}

/** plain text in a private chat: the current step, a pool or token address, or a hint */
async function plainText(user, text) {
  const f = flowOf(user);
  if (f?.kind === 'swap') return swapInput(user, text);
  if (f?.kind === 'add') return addInput(user, text);
  if (f?.kind === 'create') return createInput(user, text);
  if (f?.kind === 'agent') return agentInput(user, text);
  const a = /0x[0-9a-fA-F]{40}/.exec(text)?.[0];
  if (a) {
    const list = await findPools(a);
    if (list.length) return list.length === 1 ? poolCard(list[0].pair) : poolQuery(a);
    return { text: 'That address is not a Palantius pool, and no pool trades it yet. /create opens one.', buttons: MENU };
  }
  return { text: 'Type a command like /swap 0.1 ETH USDG, or pick from the menu.', buttons: MENU };
}

async function callback(user, chat, data, msgId) {
  if (data.startsWith('ag:')) return agentCallback(user, chat, msgId, data);
  if (data.startsWith('m:')) {
    const v = data.slice(2);
    flows.delete(user);
    if (v === 'menu') { await sendStart(user, chat); return null; }
    if (v === 'agent') return { ...(await agentCommand(user, 'status')), fresh: true };
    if (v === 'wallet') return viewWallet(user);
    if (v === 'pools') return viewPools();
    if (v === 'pos') return viewPositions(user);
    if (v === 'swap') { startFlow(user, 'swap'); return swapPrompt(user); }
    if (v === 'add') { startFlow(user, 'add'); return addPrompt(user); }
    if (v === 'remove') return removeList(user);
    if (v === 'create') { startFlow(user, 'create'); return createPrompt(user); }
    if (v === 'alerts') return viewAlerts(user);
    if (v === 'withdraw') return WITHDRAW_HELP;
    if (v === 'export') return { ...(await command(user, chat, '/export')), fresh: true };
    return { text: HELP(), buttons: MENU };
  }
  if (data === 'pl') return viewPools(false, true);
  if (data.startsWith('p:')) return poolCard(data.slice(2));
  if (data.startsWith('pr:')) return { ...(await poolCard(data.slice(3))), fresh: false };
  if (data.startsWith('al:')) return viewAlerts(user, data === 'al:on');
  if (data.startsWith('no:')) { pending.delete(data.slice(3)); return { text: 'Cancelled. Nothing was sent.', buttons: [[BACK]] }; }
  if (data === 'f:x') { flows.delete(user); return { text: 'Stopped. Nothing was sent.', buttons: [[BACK]] }; }
  if (data.startsWith('rm:p:')) return { ...(await removePick(user, data.slice(5))), fresh: true };
  if (data.startsWith('rm:x:')) { const [, , pair, v] = data.split(':'); return prepareRemove(user, pair, Number(v)); }
  if (data.startsWith('sw:p:')) {
    const p = await C.pairAt(data.slice(5));
    startFlow(user, 'swap', { from: asT(p.x), to: asT(p.y) });
    return { ...(await swapPrompt(user)), fresh: true };
  }
  if (data.startsWith('ad:p:')) {
    const f = flowOf(user);
    const d = f?.kind === 'add' && !f.d.pair ? f.d : {};
    const queued = d.pending;
    delete d.pending; delete d.choices;
    d.pair = getAddress(data.slice(5));
    startFlow(user, 'add', d);
    if (queued?.length) Object.assign(d, await addAmounts(queued, await C.pairAt(d.pair), user));
    return { ...(await addPrompt(user)), fresh: !f || f.kind !== 'add' };
  }
  const f = flowOf(user);
  if (data === 'f:b') {
    if (!f) return { text: 'That step is closed. Start again from the menu.', buttons: MENU };
    f.exp = Date.now() + 30 * 60e3;
    const d = f.d;
    if (f.kind === 'swap') { if (d.to) delete d.to; else delete d.from; return swapPrompt(user); }
    if (f.kind === 'add') { const s = addNext(d); if (s === 'review') delete d.bins; else if (s === 'bins') delete d.shape; else if (s === 'shape') { delete d.ax; delete d.ay; } else { delete d.pair; delete d.choices; } return addPrompt(user); }
    if (f.kind === 'create') { const s = crNext(d); const order = ['x', 'y', 'binStep', 'price']; const i = s === 'review' ? 3 : CR_STEPS.indexOf(s) - 1; if (i >= 0) delete d[order[i]]; return createPrompt(user); }
    if (f.kind === 'agent') return agentBack(user, d);
  }
  if (data.startsWith('sw:')) {
    if (!f || f.kind !== 'swap') return { text: 'That swap is closed. Start again with /swap.', buttons: [[['Swap', 'm:swap'], BACK]] };
    f.exp = Date.now() + 30 * 60e3;
    const [, k, v] = data.split(':');
    if (k === 'f') { f.d.from = await findToken(v); return swapPrompt(user); }
    if (k === 't') { f.d.to = await findToken(v); return swapPrompt(user); }
    if (k === 'flip') { [f.d.from, f.d.to] = [f.d.to, f.d.from]; return swapPrompt(user); }
    if (k === 'a' && f.d.from && f.d.to) return prepareSwap(user, f.d.from, f.d.to, { pct: Number(v) });
    return swapPrompt(user);
  }
  if (data.startsWith('ad:')) {
    if (!f || f.kind !== 'add') return { text: 'That deposit is closed. Start again with /add.', buttons: [[['Add liquidity', 'm:add'], BACK]] };
    f.exp = Date.now() + 30 * 60e3;
    const [, k, v] = data.split(':');
    if (k === 's' && shapeOf(v)) f.d.shape = shapeOf(v);
    if (k === 'b') f.d.bins = binsOf(v);
    return addPrompt(user);
  }
  if (data.startsWith('cr:')) {
    if (!f || f.kind !== 'create') return { text: 'That step is closed. Start again with /create.', buttons: [[['Create a pool', 'm:create'], BACK]] };
    f.exp = Date.now() + 30 * 60e3;
    const [, k, v] = data.split(':');
    if (k === 'q' && crNext(f.d) === 'quote') await setCreateField(f.d, 'quote', v);
    if (k === 'b' && crNext(f.d) === 'step') await setCreateField(f.d, 'step', v);
    return createPrompt(user);
  }
  return null;
}

/* ================================================================== groups */
const DM_ONLY = new Set(['/swap', '/add', '/remove', '/positions', '/position', '/create', '/wallet', '/balance', '/withdraw', '/send', '/export', '/slippage', '/alerts', '/alert', '/agent', '/agents', '/cancel', '/menu']);
const dmButton = (param = '') => [[['Open Palantius bot', { url: BOT_URL + (param ? `?start=${param}` : '') }]]];
const GROUP_HELP = () => `<b>Palantius</b>\nIn this group: /pools@${USERNAME} for the biggest and newest pools, /pool@${USERNAME} NVDA/USDG for a pool card.\nSwaps, liquidity and wallets work in a private chat with me.\n${SITE}`;
async function groupMessage(msg) {
  const chat = msg.chat.id;
  if (msg.new_chat_members?.some((m) => m.is_bot && m.username?.toLowerCase() === USERNAME)) {
    await T.send(chat, GROUP_HELP(), dmButton());
    return;
  }
  const text = msg.text || '';
  if (!text.startsWith('/')) return;
  if (tooFast(`g${chat}`, 20)) return;
  const thread = msg.is_topic_message && msg.message_thread_id ? { message_thread_id: msg.message_thread_id } : {};
  const say = (t, b) => T.send(chat, t, b, thread);
  const { cmd, target, rest } = splitCmd(text);
  if (target && target !== USERNAME) return; // another bot's command
  try {
    if (cmd === '/pools') { const v = await viewPools(true); await say(v.text, v.buttons); return; }
    if (cmd === '/pool') { const v = rest ? await poolQuery(rest, { group: true }) : await viewPools(true); await say(v.text, v.buttons); return; }
    if (cmd === '/start' || cmd === '/help') { await say(GROUP_HELP(), dmButton()); return; }
    if (DM_ONLY.has(cmd)) { await say('Swaps, liquidity and wallets work in a private chat with me, so your wallet stays yours alone.', dmButton()); return; }
  } catch (e) { await say(errText(e)); }
}
async function groupCallback(cq) {
  const data = String(cq.data || ''), chat = cq.message.chat.id;
  if (!(data.startsWith('p:') || data === 'pl')) { await T.answer(cq.id, 'Open a private chat with me to trade.'); return; }
  if (tooFast(`g${chat}`, 20)) { await T.answer(cq.id, 'One moment.'); return; }
  await T.answer(cq.id);
  try {
    if (data.startsWith('p:')) { const v = await poolCard(data.slice(2), { group: true }); await T.send(chat, v.text, v.buttons); return; }
    const v = await viewPools(true, true);
    await T.edit(chat, cq.message.message_id, v.text, v.buttons);
  } catch (e) { await T.send(chat, errText(e)); }
}

/* ================================================================== updates */
// plain errors are written HTML-safe (user input inside them is escaped); anything else is escaped here
const errText = (e) => (e?.plain ? e.message : esc(C.explain(e)));
const errOut = (e) => ({ text: errText(e), buttons: null });
async function deliver(chat, out, { msgId, fromMedia } = {}) {
  if (!out) return;
  // views opened from a button replace that message, except cards and previews marked fresh, and anything opened from
  // the /start animation (its caption is not text to edit), which arrive as new messages
  if (msgId && !fromMedia && !out.fresh) return T.edit(chat, msgId, out.text, out.buttons);
  return T.send(chat, out.text, out.buttons);
}

async function onUpdate(u) {
  state.updates++;
  const msg = u.message;
  if (msg) {
    const user = String(msg.from?.id || ''), chat = msg.chat.id;
    if (!user || msg.from?.is_bot) return;
    if (msg.chat.type !== 'private') { await groupMessage(msg).catch((e) => log('group error', e.shortMessage || e.message)); return; }
    const fast = tooFast(user);
    if (fast) { if (fast === 'first') await T.send(chat, 'That is a lot of messages in a minute. Give me a moment, then try again.'); return; }
    if (!MASTER || !C.LIVE) { await T.send(chat, 'The bot is not set up yet. Try again later.'); return; }
    if (typeof msg.text !== 'string') return;
    await locked(user, async () => {
      S.upsert(user, { chat });
      T.typing(chat);
      let out;
      try { out = msg.text.startsWith('/') ? await command(user, chat, msg.text) : await plainText(user, msg.text); }
      catch (e) { out = errOut(e); if (!e.plain) log('command error', e.shortMessage || e.message); }
      try { await deliver(chat, out); } catch (e) { log('send error', e.message); }
    });
  } else if (u.callback_query) {
    const cq = u.callback_query, user = String(cq.from?.id || ''), chat = cq.message?.chat?.id, msgId = cq.message?.message_id;
    if (!user || !chat) { await T.answer(cq.id); return; }
    if (cq.message.chat.type !== 'private') { await groupCallback(cq).catch((e) => log('group callback error', e.shortMessage || e.message)); return; }
    if (!MASTER || !C.LIVE) { await T.answer(cq.id, 'The bot is not set up yet.'); return; }
    if (tooFast(user)) { await T.answer(cq.id, 'One moment.'); return; }
    await T.answer(cq.id);
    const fromMedia = !!(cq.message.animation || cq.message.video || cq.message.document || cq.message.photo);
    await locked(user, async () => {
      S.upsert(user, { chat });
      const data = String(cq.data || '');
      if (data.startsWith('ok:')) { await confirm(user, chat, msgId, data.slice(3)); return; }
      let out;
      try { out = await callback(user, chat, data, msgId); }
      catch (e) { out = { ...errOut(e), buttons: [[BACK]], fresh: true }; if (!e.plain) log('callback error', e.shortMessage || e.message); }
      try { await deliver(chat, out, { msgId, fromMedia }); } catch (e) { log('send error', e.message); }
    });
  }
}

/* ================================================================== main */
async function poll() {
  let offset = 0;
  for (;;) {
    if (!T.hasToken) { state.lastError = 'no TELEGRAM_BOT_TOKEN'; await sleep(60e3); continue; }
    try {
      const ups = await T.call('getUpdates', { offset, timeout: 25, allowed_updates: ['message', 'callback_query'] }, 40_000);
      state.polls++; state.lastPoll = new Date().toISOString(); state.lastError = null;
      for (const u of ups) {
        offset = u.update_id + 1;
        onUpdate(u).catch((e) => log('update error', e.message));
      }
    } catch (e) {
      state.lastError = e.message;
      log('poll error', e.message);
      await sleep((e.retryAfter || 3) * 1000);
    }
  }
}

async function setup() {
  if (!T.hasToken) return;
  try {
    const me = await T.call('getMe');
    USERNAME = String(me.username || USERNAME).toLowerCase();
    state.username = me.username;
  } catch (e) { log('getMe', e.message); }
  await T.call('deleteWebhook', { drop_pending_updates: false }).catch((e) => log('deleteWebhook', e.message));
  try {
    const cmds = JSON.parse(readFileSync(new URL('./commands.json', import.meta.url), 'utf8'));
    await T.call('setMyCommands', { commands: cmds.private, scope: { type: 'all_private_chats' } });
    await T.call('setMyCommands', { commands: cmds.groups, scope: { type: 'all_group_chats' } });
    await T.call('setMyDescription', { description: cmds.description });
    await T.call('setMyShortDescription', { short_description: cmds.short_description });
  } catch (e) { log('setMyCommands', e.message); }
}

// The market indexer (market.mjs: palantius.app/terminal and /dashboard) runs as its own process, started again if it
// stops. It gets no secret: only the variables named here. /market/* is passed on to it. MARKET=1 turns it on.
const MARKET_PORT = process.env.MARKET_PORT || '8081';
function startMarket() {
  const env = { MARKET_PORT }; for (const k of ['PATH', 'HOME', 'DATA_DIR', 'RPC', 'MARKET_DAYS', 'MARKET_SEC']) if (process.env[k]) env[k] = process.env[k];
  const c = spawn(process.execPath, ['--max-old-space-size=200', new URL('./market.mjs', import.meta.url).pathname], { stdio: 'inherit', env });
  c.on('error', (e) => log('market', e.message)); c.on('exit', (code) => { log('market stopped', code); setTimeout(startMarket, 5000); });
}
if (process.env.MARKET === '1') startMarket();
function market(req, res) {
  if (!String(req.url).startsWith('/market/')) return false;
  const down = () => { if (!res.headersSent) res.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end('{"ok":false,"error":"the market feed is starting"}'); };
  const r = httpRequest({ host: '127.0.0.1', port: MARKET_PORT, path: req.url, method: 'GET', timeout: 8000 }, (a) => { res.writeHead(a.statusCode, a.headers); a.pipe(res); });
  r.on('timeout', () => r.destroy(new Error('timeout'))); r.on('error', down); r.end(); return true;
}

createServer((req, res) => {
  if (market(req, res)) return; // /market/*: candles, trades and launches (market.mjs), reached through palantius.app/api/market/*
  if (serveShare(req, res)) return; // /e/<key> and /e/<key>.png: the PnL share pages and cards (share.mjs)
  if (PNL.handle(req, res)) return; // /pnl/*: PnL cards (pnl.mjs), reached through palantius.app/api/pnl/*
  if (FORUM.handle(req, res)) return; // /forum/*: the Palantius Forum (forum.mjs), reached through palantius.app/api/forum/*
  // the public edge (reached through palantius.app/e/*, /api/pnl/* and
  // /api/forum/*) serves only /e/, /pnl/ and /forum/: the state below stays
  // internal (Fly's proxy adds fly-client-ip / fly-request-id; a local or `fly ssh` request has neither)
  if (req.headers['fly-client-ip'] || req.headers['fly-request-id']) { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('not found'); return; }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ...state, users: S.count(), alertUsers: S.where((u) => u.alerts).length, agentUsers: S.where((u) => u.agent?.on).length, agentAuto: S.where((u) => u.agent?.on && u.agent?.mode === 'auto').length, pending: pending.size, flows: flows.size }, null, 2));
}).listen(Number(process.env.PORT || 8080), () => log('palantius bot', 'token', T.hasToken, 'master', !!MASTER, 'live', C.LIVE, 'rpc', C.RPCS.map((u) => new URL(u).host).join(',')));
setup().finally(poll);
alertLoop();
agentLoop(); // the agent's watcher: each user with /agent on, every AGENT_SEC
C.allPairs().catch((e) => log('pair list', e.shortMessage || e.message)); // warm the pool list before the first user asks
process.on('SIGTERM', () => { S.saveNow(); process.exit(0); });
