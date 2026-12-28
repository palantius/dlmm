// The bot's agent (/agent) end to end on a local anvil fork of Robinhood Chain, against the live Palantius contracts
// (data/deployments.json), with a mock Telegram Bot API. Nothing reaches Robinhood Chain or Telegram: every write goes
// to the fork, the mock answers every Bot API call, and nothing is written outside a temp dir.
//   node bot/test/agent-fork.mjs     (cd bot && npm run test:agent-fork)
//     FORK_RPC=...   fork through this RPC; by default the test starts tools/rpc-local.mjs (DNS-over-HTTPS relay to
//                    Robinhood Chain) on a free port, and checks at the end that it saw no eth_sendRawTransaction
//     ANVIL_PORT=... the fork's port (default: a free one)   AGENT_FORK_LOG=file  the chat transcript
//
// The bot's master key is a throwaway made here in memory for this run (randomBytes): passed to the bot process only,
// never printed or written, and checked to be absent from the bot's output and users.json. The bot wallet derived from
// it is funded on the fork only. A trader (a fresh random address, impersonated on the fork) adds depth and moves prices.
//
// It proves, through the bot's own chat flows:
//   1. /agent sets the rules with buttons: one pool (the live ETH/USDG pool, bin step 10), max 0.03 ETH + 50 USDG
//      (2 ETH is refused by the prelim cap), Spot, 5 bins each side, min interval 90 s (30 s is refused); on in Ask me
//   2. a second position in another pool (ETH/USDG at bin step 25, opened on the fork) that the rules do not list
//   3. Ask me: the price leaves the range, the watcher sends the plan, Confirm executes a replace (approveForAll,
//      removeLiquidityNATIVE, addLiquidityNATIVE); it adds back at most the max amounts, the rest stays in the wallet
//   4. Auto (after the opt-in screen): the price leaves the new range at once; inside the 90 s interval nothing is sent;
//      after it the bot replaces on its own, within the rules
//   5. the pool not in the rules keeps every share through all of it; /agent off goes back to Ask me
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createServer as netServer } from 'node:net';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHmac, randomBytes } from 'node:crypto';
import { privateKeyToAccount } from 'viem/accounts';
import { getAddress } from 'viem';
import { encodeCall, readContract, decodeCall, liquidityParameters, swapPath, fn } from '../../js/dlmm/calls.js';
import { buildDistribution } from '../../js/dlmm/strategy.js';
import { priceFromId, idFromPrice, unpackAmounts } from '../../js/dlmm/math.js';
import { event } from '../../js/dlmm/abi.js';
import { decodeLog } from '../../js/dlmm/calls.js';

const BOT = fileURLToPath(new URL('..', import.meta.url));
const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const DEP = JSON.parse(readFileSync(join(ROOT, 'data/deployments.json'), 'utf8'));
const TMP = mkdtempSync(join(tmpdir(), 'palantius-agent-fork-'));
const TOKEN = '123456:AGENTFORKTESTAGENTFORKTESTAGENTFORK';
const MASTER = '0x' + randomBytes(32).toString('hex'); // this run only, in memory
const USER = 5005;
const WETH = '0x0bd7d308f8e1639fab988df18a8011f41eacad73';
const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168';
const HOLDER = '0x52e65b17fb6e5ba00ed806f37afcd2daa50271ca'; // Uniswap v3 WETH/USDG: USDG moved from it on the fork only
const POOL_A = '0x99ad75d2fdaf8bb2dd032ed15f928c634ddb87a3'; // the live ETH/USDG pool, bin step 10
const E = 10n ** 18n;
const MAX_X = 3n * E / 100n, MAX_Y = 50n * 10n ** 6n, INTERVAL = 90;
const MAX = 2n ** 256n - 1n;
const kids = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const T0 = Date.now();
let passed = 0;
const ok = (cond, what) => { if (!cond) throw new Error('FAILED: ' + what); passed++; console.log('  ok', what); };
const outcomes = [];
function cleanup() { for (const k of kids) { try { k.kill('SIGTERM'); } catch {} } }
process.on('exit', cleanup);
process.on('SIGINT', () => process.exit(1));
const freePort = () => new Promise((res, rej) => { const s = netServer(); s.unref(); s.on('error', rej); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });

/* ------------------------------------------------------------------ the fork */
let relayOut = '', upstream = process.env.FORK_RPC;
const once = async (url, method, params = []) => (await (await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(20_000) })).json()).result;
if (!upstream) {
  const port = await freePort();
  const relay = spawn('node', [join(ROOT, 'tools/rpc-local.mjs')], { env: { PATH: process.env.PATH, HOME: process.env.HOME, PORT: String(port), RPC_QUIET: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  kids.push(relay);
  relay.stdout.on('data', (d) => (relayOut += d)); relay.stderr.on('data', (d) => (relayOut += d));
  upstream = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) { try { if (Number(await once(upstream, 'eth_chainId')) === 4663) break; } catch {} if (i > 60) throw new Error('the relay to Robinhood Chain did not start'); await sleep(500); }
}
if (Number(await once(upstream, 'eth_chainId')) !== 4663) throw new Error(`${upstream} is not Robinhood Chain`);
const head = Number(await once(upstream, 'eth_blockNumber'));
let liveGas = 20_000_000n;
try { liveGas = BigInt(await once(upstream, 'eth_gasPrice')) || liveGas; } catch {}
const P = { anvil: Number(process.env.ANVIL_PORT) || await freePort(), tg: await freePort(), bot: await freePort() };
console.log(`fork of Robinhood Chain at block ${head - 20} via ${process.env.FORK_RPC ? new URL(upstream).host : 'a local DoH relay'}, ports ${JSON.stringify(P)}`);
const anvil = spawn('anvil', ['--fork-url', upstream, '--fork-block-number', String(head - 20), '--port', String(P.anvil), '--chain-id', '4663',
  '--compute-units-per-second', '40', '--retries', '10', '--fork-retry-backoff', '1500', '--timeout', '60000',
  '--gas-price', String(liveGas), '--block-base-fee-per-gas', String(liveGas), '--silent'], { stdio: 'ignore' });
kids.push(anvil);
const RPC = `http://127.0.0.1:${P.anvil}`;
let nid = 0;
async function rpc(method, params = []) {
  const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++nid, method, params }) });
  const j = await r.json();
  if (j.error) throw Object.assign(new Error(`${method}: ${j.error.message}`), { data: j.error.data });
  return j.result;
}
for (let i = 0; ; i++) { try { if (Number(await rpc('eth_chainId')) === 4663) break; } catch {} if (i > 80) throw new Error('anvil did not start'); await sleep(500); }
if (!/anvil/i.test(String(await rpc('web3_clientVersion')))) throw new Error('refused: the fork is not anvil');
const hex = (v) => '0x' + BigInt(v).toString(16);
const view = (address, contract, name, args = []) => readContract(({ method, params }) => rpc(method, params), { address, contract, name, args });
async function receipt(hash, label) {
  for (let i = 0; i < 1200; i++) { const r = await rpc('eth_getTransactionReceipt', [hash]); if (r) return r; await sleep(100); }
  throw new Error(`no receipt for ${label}`);
}
async function send(from, to, data, value = 0n, label = '') {
  const r = await receipt(await rpc('eth_sendTransaction', [{ from, to, data, value: hex(value) }]), label);
  if (r.status !== '0x1') throw new Error(`${label} reverted`);
  return r;
}
const deadline = async () => Number((await rpc('eth_getBlockByNumber', ['latest', false])).timestamp) + 3600;
const activeOf = async (pair) => Number(await view(pair, 'LBPair', 'getActiveId'));
const ethOf = async (a) => BigInt(await rpc('eth_getBalance', [a, 'latest']));
const nonceOf = async (a) => Number(await rpc('eth_getTransactionCount', [a, 'latest']));
/** the bins `who` holds in a pair (the lens, 500 each side of the price) -> Map id -> balance */
const AROUND = 100; // also the bot's LENS_AROUND below
async function held(pair, who) {
  // 100 bins each side holds every range here. Each bin is one storage read from the chain on a fresh fork (about 0.4 s
  // through the DoH relay), so 500 each side can pass the 300 s a fetch waits for an answer.
  const r = await view(DEP.lens, 'PalantiusLens', 'getUserBinsAround', [pair, who, AROUND, AROUND]);
  return new Map(r.bins.filter((b) => BigInt(b.balance) > 0n).map((b) => [Number(b.id), BigInt(b.balance)]));
}
const rangeOf = (m) => { const ids = [...m.keys()]; return { lo: Math.min(...ids), hi: Math.max(...ids) }; };

/* ------------------------------------------------------------------ wallets (fork only) */
const BOT_ADDR = privateKeyToAccount('0x' + createHmac('sha256', Buffer.from(MASTER.slice(2), 'hex')).update(`palantius-bot/wallet/v1/${USER}/0`).digest('hex')).address.toLowerCase();
const TRADER = '0x' + randomBytes(20).toString('hex');
console.log(`bot wallet ${BOT_ADDR} (from a throwaway master key), trader ${TRADER}`);
for (const a of [BOT_ADDR, TRADER]) if ((await rpc('eth_getCode', [a, 'latest'])) !== '0x') throw new Error('a test address has code');
await rpc('anvil_setBalance', [BOT_ADDR, hex(E)]);
await rpc('anvil_setBalance', [TRADER, hex(100n * E)]);
await rpc('anvil_impersonateAccount', [TRADER]);
await rpc('anvil_impersonateAccount', [HOLDER]);
await rpc('anvil_setBalance', [HOLDER, hex(E)]);
await send(HOLDER, USDG, encodeCall('ERC20', 'transfer', [BOT_ADDR, 300n * 10n ** 6n]), 0n, 'fund the bot wallet with USDG');
await send(HOLDER, USDG, encodeCall('ERC20', 'transfer', [TRADER, 6000n * 10n ** 6n]), 0n, 'fund the trader with USDG');
await rpc('anvil_stopImpersonatingAccount', [HOLDER]);
await send(TRADER, USDG, encodeCall('ERC20', 'approve', [DEP.router, MAX]), 0n, 'trader approve');
// a second ETH/USDG pool, at bin step 25, opened on the fork near the live pool's price: the pool the rules leave out
const aStart = await activeOf(POOL_A);
const idB = idFromPrice(priceFromId(aStart, 10, 18, 6), 25, 18, 6);
await send(TRADER, DEP.factory, encodeCall('LBFactory', 'createLBPair', [WETH, USDG, idB, 25]), 0n, 'open ETH/USDG at bin step 25');
const POOL_B = getAddress((await view(DEP.factory, 'LBFactory', 'getLBPairInformation', [WETH, USDG, 25])).LBPair);
// warm the fork with what the bot reads first (the pool list, the quoter's routes)
await view(DEP.lens, 'PalantiusLens', 'getPairs', [0, 100]);
console.log(`pool A ${POOL_A} (live, bin step 10, active ${aStart}); pool B ${POOL_B} (opened on the fork, bin step 25)`);

/**
 * The trader adds USDG depth in the 15 bins under `lo` and sells ETH until the active bin is `lo - 8`, below the range.
 * Same recipe as js/dlmm/test/agent-fork.test.mjs.
 */
async function pushBelow(pair, lo, label) {
  const step = Number(await view(pair, 'LBPair', 'getBinStep'));
  const a0 = await activeOf(pair);
  const depth = buildDistribution({ strategy: 'spot', activeId: a0, minId: lo - 15, maxId: lo - 1, amountX: 0n, amountY: 1500n * 10n ** 6n });
  const lp = liquidityParameters({ tokenX: WETH, tokenY: USDG, binStep: step, amountX: 0n, amountY: 1500n * 10n ** 6n, distribution: depth, to: TRADER, deadline: await deadline() });
  await send(TRADER, DEP.router, encodeCall('LBRouter', 'addLiquidity', [lp]), 0n, `${label}: trader depth`);
  const target = lo - 8;
  const bins = await view(DEP.lens, 'PalantiusLens', 'getBins', [pair, target, a0]);
  const out = bins.filter((b) => b.id > target).reduce((s, b) => s + BigInt(b.reserveY), 0n) + BigInt(bins.find((b) => b.id === target).reserveY) / 2n;
  const q = await view(DEP.router, 'LBRouter', 'getSwapIn', [pair, out, true]);
  await send(TRADER, DEP.router, encodeCall('LBRouter', 'swapExactNATIVEForTokens', [0n, swapPath([WETH, USDG], [step]), TRADER, await deadline()]), BigInt(q.amountIn), `${label}: trader sells ETH`);
  const a1 = await activeOf(pair);
  console.log(`  ${label}: active bin ${a0} -> ${a1} (range starts at ${lo})`);
  return a1;
}

/* ------------------------------------------------------------------ a mock Telegram */
const queue = [], log = [], setup = [];
let nextUpdate = 1, nextMsg = 100;
const msgs = new Map();
const buttonsOf = (rm) => (rm?.inline_keyboard || []).flat().map((b) => ({ text: b.text, data: b.callback_data, url: b.url }));
createServer(async (req, res) => {
  const reply = (result) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, result }));
  const m = /^\/bot([^/]+)\/(\w+)$/.exec(req.url);
  if (!m || m[1] !== TOKEN) return res.writeHead(401).end(JSON.stringify({ ok: false, description: 'Unauthorized' }));
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const buf = Buffer.concat(chunks);
  let p = {};
  if ((req.headers['content-type'] || '').startsWith('multipart/form-data')) p = { _multipart: true };
  else if (buf.length) p = JSON.parse(buf.toString());
  const record = (type, id) => { log.push({ type, method: m[2], id, chat: p.chat_id, text: p.text ?? p.caption ?? '', buttons: buttonsOf(p.reply_markup) }); };
  switch (m[2]) {
    case 'getMe': return reply({ id: 999, is_bot: true, first_name: 'Palantius', username: 'palantius_bot' });
    case 'getUpdates': {
      const end = Date.now() + Math.min(p.timeout || 0, 5) * 1000, off = p.offset || 0;
      for (const u of queue) if (u.update_id < off) u.done = true;
      while (Date.now() < end && !queue.some((u) => !u.done && u.update_id >= off)) await sleep(40);
      return reply(queue.filter((u) => !u.done && u.update_id >= off));
    }
    case 'sendMessage': { const id = nextMsg++; msgs.set(id, { text: p.text, buttons: buttonsOf(p.reply_markup) }); record('send', id); return reply({ message_id: id, chat: { id: p.chat_id }, text: p.text }); }
    case 'sendAnimation': { const id = nextMsg++; msgs.set(id, { kind: 'animation', text: p.caption }); record('animation', id); return reply({ message_id: id, chat: { id: p.chat_id }, animation: { file_id: 'ANIM' } }); }
    case 'editMessageText': { const x = msgs.get(p.message_id); if (x) { x.text = p.text; x.buttons = buttonsOf(p.reply_markup); } record('edit', p.message_id); return reply(true); }
    case 'editMessageReplyMarkup': { const x = msgs.get(p.message_id); if (x) x.buttons = []; return reply(true); }
    case 'setMyCommands': case 'setMyDescription': case 'setMyShortDescription': case 'deleteWebhook': setup.push({ method: m[2], p }); return reply(true);
    default: return reply(true);
  }
}).listen(P.tg, '127.0.0.1');
const say = (text) => queue.push({ update_id: nextUpdate++, message: { message_id: nextMsg++, from: { id: USER, is_bot: false, first_name: 'T' }, chat: { id: USER, type: 'private' }, date: Math.floor(Date.now() / 1000), text } });
const press = (msgId, data) => queue.push({ update_id: nextUpdate++, callback_query: { id: String(nextUpdate), from: { id: USER }, message: { message_id: msgId, chat: { id: USER, type: 'private' }, text: msgs.get(msgId)?.text || '' }, data } });
let cursor = 0;
async function expect(re, ms = 120_000, what = String(re)) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    for (let i = cursor; i < log.length; i++) if (log[i].type !== 'animation' && re.test(log[i].text)) { cursor = i + 1; return log[i]; }
    await sleep(80);
  }
  throw new Error(`no bot message matching ${what} within ${ms} ms. Last: ${log.slice(-3).map((e) => `[${e.type}] ${e.text}`).join(' || ')}`);
}
const button = (e, re) => { const b = e.buttons.find((x) => re.test(x.text)); if (!b) throw new Error(`no button ${re} in [${e.buttons.map((x) => x.text).join(', ')}]`); return b.data; };
const strip = (t) => String(t).replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"');
const txHashes = (t) => [...t.matchAll(/robinhoodchain\.blockscout\.com\/tx\/(0x[0-9a-f]{64})/g)].map((m) => m[1]);
const RESULT = /Agent: |Added liquidity|Nothing to do|did not complete|refused|failed|expired|not enough/i;

/* ------------------------------------------------------------------ the bot */
const env = {
  PATH: process.env.PATH, HOME: process.env.HOME, // nothing else of this shell: no X or Anthropic keys reach the bot
  FEED: '0', XREPLY: 'off', TELEGRAM_API: `http://127.0.0.1:${P.tg}`, TELEGRAM_BOT_TOKEN: TOKEN, BOT_MASTER_KEY: MASTER, RPC, SEND_RPC: RPC,
  DATA_DIR: join(TMP, 'data'), PORT: String(P.bot), RATE_PER_MIN: '400', MAX_ETH: '1', CONFIRM_SEC: '300', ALERT_SEC: '3600',
  AGENT_SEC: '3', AGENT_BACKOFF_SEC: '20', AGENT_CONFIRM_SEC: '600',
  LENS_AROUND: String(AROUND),
  AGENTIC_JSON: JSON.stringify({ openAt: '2026-01-01T00:00:00Z' }), // past the tester hours: open to everyone (agent-gate.mjs tests the gate)
};
const bot = spawn('node', [join(BOT, 'bot.mjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
kids.push(bot);
let botOut = '';
bot.stdout.on('data', (d) => (botOut += d)); bot.stderr.on('data', (d) => (botOut += d));
const users = () => { try { return JSON.parse(readFileSync(join(TMP, 'data/users.json'), 'utf8')).users; } catch { return {}; } };
const agentRec = () => users()[String(USER)]?.agent || {};
/** the store writes users.json 500 ms after a change: wait for the record to show it */
async function settle(pred, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const r = agentRec(); if (pred(r)) return r; await sleep(100); }
  return agentRec();
}
const keyA = POOL_A.toLowerCase();
/** the router call in a transaction, decoded */
async function routerCall(hash) {
  const tx = await rpc('eth_getTransactionByHash', [hash]);
  const name = ['addLiquidityNATIVE', 'removeLiquidityNATIVE', 'addLiquidity', 'removeLiquidity'].find((n) => tx.input.startsWith(fn('LBRouter', n).selector));
  return { tx, name, args: name ? decodeCall(fn('LBRouter', name), tx.input) : null };
}
/** every transaction a report links: each landed, from the bot wallet */
async function checkLinked(text, label) {
  const out = [];
  for (const h of txHashes(text)) {
    const r = await receipt(h, label);
    const c = await routerCall(h);
    const name = c.name || (c.tx.input.startsWith(fn('LBPair', 'approveForAll').selector) ? 'approveForAll' : c.tx.input.startsWith(fn('ERC20', 'approve').selector) ? 'approve' : 'other');
    ok(r.status === '0x1' && r.from.toLowerCase() === BOT_ADDR, `${label}: ${name} ${h.slice(0, 10)}… landed, sent by the bot wallet (gas ${Number(BigInt(r.gasUsed))})`);
    out.push({ hash: h, name, gas: Number(BigInt(r.gasUsed)), fee: BigInt(r.gasUsed) * BigInt(r.effectiveGasPrice), call: c, rc: r });
  }
  return out;
}
/** the token X a removal took out of the pair (its WithdrawnFromBins events) */
const withdrawnX = (rc, pair) => rc.logs.filter((l) => l.address.toLowerCase() === pair.toLowerCase() && l.topics[0] === event('LBPair', 'WithdrawnFromBins').topic)
  .reduce((s, l) => s + decodeLog(event('LBPair', 'WithdrawnFromBins'), l).amounts.reduce((t, a) => t + unpackAmounts(a).x, 0n), 0n);

try {
  for (let i = 0; i < 100 && !setup.some((s) => s.method === 'setMyShortDescription'); i++) await sleep(100);
  const priv = setup.find((s) => s.method === 'setMyCommands' && s.p.scope?.type === 'all_private_chats');
  ok(priv?.p.commands.some((c) => c.command === 'agent'), 'setMyCommands lists /agent for private chats');

  console.log('two positions: ETH/USDG 10 (pool A) and ETH/USDG 25 (pool B)');
  say(`/add ${POOL_A} 0.05 ETH 80 USDG curve 3`);
  let card = await expect(/Add liquidity to ETH \/ USDG/, 180_000);
  press(card.id, button(card, /Confirm deposit/));
  let res = await expect(RESULT, 180_000);
  ok(/Added liquidity to ETH \/ USDG/.test(res.text), `/add: 0.05 ETH + 80 USDG, Curve, 3 bins each side in pool A`);
  const posA0 = await held(POOL_A, BOT_ADDR);
  say(`/add ${POOL_B} 0.02 ETH 30 USDG spot 2`);
  card = await expect(/Add liquidity to ETH \/ USDG/, 180_000);
  press(card.id, button(card, /Confirm deposit/));
  res = await expect(RESULT, 180_000);
  ok(/Added liquidity to ETH \/ USDG/.test(res.text), '/add: 0.02 ETH + 30 USDG, Spot, 2 bins each side in pool B');
  const posB0 = await held(POOL_B, BOT_ADDR);
  ok(posA0.size === 7 && posB0.size === 5, `pool A holds ${posA0.size} bins ${JSON.stringify(rangeOf(posA0))}, pool B ${posB0.size} bins ${JSON.stringify(rangeOf(posB0))}`);
  // pool B leaves its range before the agent is on, and stays out of it: the agent must leave it alone all along
  const bOut = await pushBelow(POOL_B, rangeOf(posB0).lo, 'pool B');
  ok(bOut < rangeOf(posB0).lo, `pool B is out of range (active bin ${bOut} below ${rangeOf(posB0).lo})`);

  console.log('/agent: the rules, with buttons');
  say('/agent');
  let e = await expect(/<b>Agent<\/b> · step 1 of 5/);
  ok(/watches the pools you pick/.test(e.text) && e.buttons.some((b) => b.data === `ag:t:${POOL_A}`) && e.buttons.some((b) => b.data === `ag:t:${POOL_B}`), 'step 1 lists the pools as buttons, both ETH/USDG pools included');
  press(e.id, `ag:t:${POOL_A}`);
  e = await expect(/step 1 of 5/);
  ok(/Picked: ETH\/USDG 10/.test(e.text) && e.buttons.some((b) => b.text === '[x] ETH/USDG 10'), 'tapping a pool picks it');
  press(e.id, 'ag:n');
  e = await expect(/step 2 of 5/);
  ok(/Max amounts/.test(e.text) && /Cap: worth at most 1 ETH/.test(e.text), 'step 2 asks for the max amounts under the prelim cap');
  say('2 ETH 10 USDG');
  ok(/capped at 1 ETH/.test((await expect(/capped|step 3 of 5/, 120_000)).text), 'max amounts worth more than the 1 ETH cap are refused');
  say('0.03 ETH 50 USDG');
  e = await expect(/step 3 of 5/, 120_000);
  press(e.id, 'ag:s:spot');
  e = await expect(/step 4 of 5/);
  ok(['5', '10', '20'].every((t) => e.buttons.some((b) => b.text === t)) && /from 0 to 100/.test(e.text), 'step 4: 5, 10 or 20 bins, or a number from 0 to 100');
  press(e.id, 'ag:w:5');
  e = await expect(/step 5 of 5/);
  ok(/at least 60 seconds/.test(e.text) && /default is 1 hour/.test(e.text), 'step 5: the min interval, at least 60 s, default 1 hour');
  say('30s');
  ok(/at least 60 seconds/.test((await expect(/at least 60 seconds|review/)).text), 'an interval under 60 s is refused');
  say('90s');
  e = await expect(/<b>Agent<\/b> · review/);
  ok(/ETH\/USDG 10: at most 0\.03 ETH \+ 50 USDG/.test(e.text) && /Spot<\/b>, 5 bins each side/.test(e.text) && /Trigger: out of range/.test(e.text) && /90 seconds<\/b>/.test(e.text) && /Ask me/.test(e.text), 'the review: one pool, max 0.03 ETH + 50 USDG, Spot, 5 bins, out of range, 90 seconds, Ask me');
  ok(e.text.includes('Out of range earns nothing. Every action costs gas.'), 'the review carries the risk line');
  press(e.id, button(e, /^Turn on$/));
  e = await expect(/Agentic DLMM<\/b> · On, Ask me/);
  const r0 = await settle((r) => r.on === true);
  ok(r0.on === true && r0.mode === 'ask' && r0.interval === 90 && r0.pools?.length === 1 && r0.pools[0].maxX === String(MAX_X) && r0.pools[0].maxY === String(MAX_Y), 'saved: on, Ask me, interval 90 s, one pool with max 0.03 ETH + 50 USDG (raw)');

  console.log('Ask me: pool A leaves its range, the plan, Confirm');
  const rA = rangeOf(posA0);
  const n0 = await nonceOf(BOT_ADDR);
  const aOut = await pushBelow(POOL_A, rA.lo, 'pool A');
  ok(aOut < rA.lo, `pool A is out of range (active bin ${aOut} below ${rA.lo})`);
  const plan = await expect(/Agent plan for ETH \/ USDG/, 120_000);
  ok(/bin step 10/.test(plan.text) && /Plan: replace/.test(plan.text) && /below your range/.test(plan.text), 'the watcher sends the plan for pool A: replace, the price is below the range');
  ok(/Add back 0\.03 ETH \+ 0 USDG as Spot/.test(plan.text) && /stays in your wallet/.test(plan.text) && /Your max for this pool: 0\.03 ETH \+ 50 USDG/.test(plan.text), 'it adds back 0.03 ETH (the max), the rest stays in the wallet');
  ok(plan.text.includes('Out of range earns nothing. Every action costs gas.') && /Gas: roughly [\d.]+ ETH, in 3 transactions/.test(plan.text), 'the plan shows the risk line and the gas for 3 transactions');
  ok(plan.buttons.map((b) => b.text).join() === 'Confirm replace,Skip', 'Confirm replace and Skip');
  ok((await nonceOf(BOT_ADDR)) === n0, 'Ask me sent nothing before Confirm');
  ok(!log.some((x) => /bin step 25/.test(x.text) && /Agent/.test(x.text)), 'no plan for pool B (not in the rules)');
  const ethBefore1 = await ethOf(BOT_ADDR);
  press(plan.id, button(plan, /Confirm replace/));
  res = await expect(RESULT, 240_000);
  ok(/Agent: replaced liquidity in ETH \/ USDG/.test(res.text) && /Took out [\d.]+ ETH \+ 0 USDG from 7 bins/.test(strip(res.text)), 'Confirm: the bot replaced pool A (took out all 7 bins)');
  const tx1 = await checkLinked(res.text, 'Ask me replace');
  ok(tx1.map((t) => t.name).join() === 'approveForAll,removeLiquidityNATIVE,addLiquidityNATIVE', 'in order: approveForAll, removeLiquidityNATIVE, addLiquidityNATIVE');
  const add1 = tx1.at(-1).call.args[0];
  ok(BigInt(add1.amountX) === MAX_X && BigInt(add1.amountY) === 0n && BigInt(tx1.at(-1).call.tx.value) === MAX_X, `the deposit is exactly the max, 0.03 ETH as value (amountX ${add1.amountX}, amountY ${add1.amountY})`);
  const posA1 = await held(POOL_A, BOT_ADDR);
  const a1 = await activeOf(POOL_A);
  ok([...posA0.keys()].every((id) => !posA1.has(id)) && rangeOf(posA1).lo <= a1 && a1 <= rangeOf(posA1).hi, `the old bins are empty and the new range ${JSON.stringify(rangeOf(posA1))} holds the active bin ${a1}`);
  // the wallet's ETH: + what the removal took out, - the 0.03 ETH deposit, - gas (and at most dust refunded)
  const out1 = withdrawnX(tx1.find((t) => t.name === 'removeLiquidityNATIVE').rc, POOL_A);
  const fees1 = tx1.reduce((s, t) => s + t.fee, 0n);
  const gain1 = (await ethOf(BOT_ADDR)) - ethBefore1;
  const drift = gain1 - (out1 - MAX_X - fees1);
  ok(out1 > MAX_X && drift >= 0n && drift < 10n ** 12n, `the removal took out ${Number(out1) / 1e18} ETH, 0.03 went back in, the other ${Number(out1 - MAX_X) / 1e18} ETH stayed in the wallet (less ${Number(fees1) / 1e18} ETH gas; ${drift} wei refunded)`);
  const last1 = (await settle((r) => r.last?.[keyA])).last?.[keyA];
  ok(Math.abs(last1 - Date.now() / 1000) < 30, 'lastActionAt for pool A is stored');
  outcomes.push(['Ask me, Confirm', tx1]);

  console.log('Auto: the opt-in, then the min interval');
  say('/agent auto');
  e = await expect(/Turn on Auto\?/);
  const optIn = strip(e.text);
  ok(/the bot will sign with your bot wallet without asking each time/.test(optIn) && optIn.includes('Out of range earns nothing. Every action costs gas.') && /turn it off any time with \/agent off/.test(optIn), 'the opt-in screen: signs without asking each time, out of range earns nothing, every action costs gas, /agent off');
  press(e.id, button(e, /^Turn on Auto$/));
  e = await expect(/Agentic DLMM<\/b> · On, Auto/);
  ok((await settle((r) => r.mode === 'auto')).mode === 'auto', 'Auto is on');
  const n1 = await nonceOf(BOT_ADDR);
  const aOut2 = await pushBelow(POOL_A, rangeOf(posA1).lo, 'pool A again');
  ok(aOut2 < rangeOf(posA1).lo, `pool A is out of its new range at once (active bin ${aOut2})`);
  const blockedFrom = Date.now() / 1000;
  const until = last1 + INTERVAL - 3;
  ok(until - blockedFrom > 5, `${Math.round(until - blockedFrom)} s of the 90 s interval left with the position out of range`);
  const seen = log.length;
  while (Date.now() / 1000 < until) await sleep(500);
  ok((await nonceOf(BOT_ADDR)) === n1 && !log.slice(seen).some((x) => /Agent: /.test(x.text)), `the min interval blocked a second action: nothing sent for ${Math.round(until - blockedFrom)} s while out of range (${Math.round(until - blockedFrom) / 3 | 0} or so watcher passes)`);

  console.log('Auto: after the interval, a replace on its own');
  res = await expect(/Agent: replaced liquidity in ETH \/ USDG/, 180_000);
  const tx2 = await checkLinked(res.text, 'Auto replace');
  ok(tx2.map((t) => t.name).join() === 'removeLiquidityNATIVE,addLiquidityNATIVE', 'Auto sent removeLiquidityNATIVE, addLiquidityNATIVE (the shares were approved already)');
  const add2 = tx2.at(-1).call.args[0];
  ok(BigInt(add2.amountX) <= MAX_X && BigInt(add2.amountY) <= MAX_Y, `Auto stayed within the max amounts (amountX ${add2.amountX}, amountY ${add2.amountY})`);
  const last2 = (await settle((r) => r.last?.[keyA] > last1)).last?.[keyA];
  ok(last2 - last1 >= INTERVAL, `Auto acted ${last2 - last1} s after the last action (min interval 90 s)`);
  ok(/Mode: Auto\. \/agent off turns it off\./.test(res.text), 'the report says Auto and how to turn it off');
  const posA2 = await held(POOL_A, BOT_ADDR);
  const a2 = await activeOf(POOL_A);
  ok(rangeOf(posA2).lo <= a2 && a2 <= rangeOf(posA2).hi, `the new range ${JSON.stringify(rangeOf(posA2))} holds the active bin ${a2}`);
  outcomes.push(['Auto', tx2]);

  console.log('the pool the rules leave out, and /agent off');
  const posB1 = await held(POOL_B, BOT_ADDR);
  ok(posB1.size === posB0.size && [...posB0].every(([id, b]) => posB1.get(id) === b), 'pool B (not in the rules) kept every share, out of range the whole time');
  ok(Object.keys(agentRec().last || {}).join() === keyA, 'lastActionAt exists for pool A only');
  const bTo = new Set([POOL_B.toLowerCase()]);
  const blockNow = Number(await rpc('eth_blockNumber'));
  let touchedB = 0;
  for (let b = blockNow - 40; b <= blockNow; b++) for (const t of (await rpc('eth_getBlockByNumber', [hex(b), true])).transactions) if (t.from.toLowerCase() === BOT_ADDR && (bTo.has(t.to?.toLowerCase()) || t.input.toLowerCase().includes(POOL_B.slice(2).toLowerCase()))) touchedB++;
  ok(touchedB === 0, 'no transaction of the bot wallet in the last 40 blocks names pool B');
  say('/agent off');
  e = await expect(/Agentic DLMM<\/b> · Off/);
  const r9 = await settle((r) => r.on === false);
  ok(r9.on === false && r9.mode === 'ask' && /mode is back to Ask me/.test(e.text), '/agent off: off, and back to Ask me');

  console.log('copy and secrets');
  const agentTexts = log.filter((x) => /Agent|agent/.test(x.text)).map((x) => `${x.text} ${x.buttons.map((b) => b.text).join(' ')}`);
  const copy = agentTexts.join('\n') + readFileSync(join(BOT, 'agent.mjs'), 'utf8') + readFileSync(join(BOT, 'commands.json'), 'utf8');
  ok(agentTexts.length > 10 && !/\p{Extended_Pictographic}/u.test(copy) && !/[–—]/.test(copy), `no emoji and no en or em dash in ${agentTexts.length} agent messages, agent.mjs or commands.json`);
  ok(!/\b(safe|safely|secure|securely|guaranteed?|audited|autonomous|partners?|demo)\b/i.test(copy), 'none of: safe, secure, guaranteed, audited, autonomous, partner, demo');
  ok(!/\b(profit|yield|APR|APY|earn (fees|more))\b/i.test(agentTexts.join('\n')), 'no profit or yield claims in the agent messages');
  ok(!botOut.includes(MASTER.slice(2)) && !botOut.includes(TOKEN) && !readFileSync(join(TMP, 'data/users.json'), 'utf8').includes(MASTER.slice(2)), 'the master key and the token are in neither the bot output nor users.json');
  const st = await (await fetch(`http://127.0.0.1:${P.bot}`)).json();
  ok(st.agentActions === 2 && st.agentPlansSent === 1 && st.agentFailures === 0 && !/0x[0-9a-f]{64}/i.test(JSON.stringify(st)), `status page: 2 agent actions, 1 plan sent, 0 failures, no key (${st.agentChecks} watcher passes)`);
  if (!process.env.FORK_RPC) {
    const sends = (relayOut.match(/eth_sendRawTransaction|eth_sendTransaction/g) || []).length;
    ok(sends === 0, 'the relay to Robinhood Chain saw no send at all (reads only)');
  }

  console.log('\ntransactions on the fork:');
  for (const [what, list] of outcomes) for (const t of list) console.log(`  ${what.padEnd(16)} ${t.name.padEnd(22)} ${t.hash}  gas ${t.gas}  success`);
  if (process.env.AGENT_FORK_LOG) writeFileSync(process.env.AGENT_FORK_LOG, log.filter((x) => x.text).map((x) => `--- ${x.type} ${x.id}\n${x.text}\n[${x.buttons.map((b) => b.text).join(' | ')}]`).join('\n'));
  console.log(`\nALL ${passed} CHECKS PASSED in ${Math.round((Date.now() - T0) / 1000)} s`);
  process.exitCode = 0;
} catch (err) {
  console.error(`\n${err.message} (after ${Math.round((Date.now() - T0) / 1000)} s)`);
  console.error('--- bot output ---\n' + botOut.replaceAll(MASTER.slice(2), '[master]').slice(-4000));
  if (process.env.AGENT_FORK_LOG) writeFileSync(process.env.AGENT_FORK_LOG, log.filter((x) => x.text).map((x) => `--- ${x.type} ${x.id}\n${x.text}\n[${x.buttons.map((b) => b.text).join(' | ')}]`).join('\n'));
  process.exitCode = 1;
} finally {
  cleanup();
  try { rmSync(TMP, { recursive: true, force: true }); } catch {}
  setTimeout(() => process.exit(process.exitCode), 300);
}
