// End to end: the bot against a mock Telegram Bot API and a local anvil fork of Robinhood Chain on which this test
// deploys Palantius itself: contracts/script/Deploy.s.sol (the launch's own script) runs from a scratch copy of contracts/,
// signed by anvil for a fresh address through impersonation. The bot reads that deployment from a record in a temp dir
// (DEPLOYMENTS_FILE). Nothing reaches Robinhood Chain or Telegram: the fork answers every write, the mock answers every
// Bot API call, and nothing is written outside the temp dir.
//   node bot/test/e2e.mjs        (FORK_RPC=... forks through another RPC; the default is the local DoH relay
//                                 http://127.0.0.1:8671. ANVIL_PORT=... picks the fork's port, else the first free one
//                                 in 8750-8759. E2E_LOG=file for the transcript)
// Test wallets are fresh addresses derived here (never anvil's default accounts: account 0 has an EIP-7702 delegation
// on Robinhood Chain). USDG (which packs balances with other fields in one slot) is funded by impersonating a real
// holder, the WETH/USDG Uniswap v3 pool, and transferring; NVDA by writing its balance slot (found with
// eth_createAccessList on the fork). The public RPC keeps only about ten minutes of history, so the fork starts near the
// head, every account the test touches is funded or read during setup, and the run takes a few minutes.
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createServer as netServer } from 'node:net';
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHmac } from 'node:crypto';
import { createPublicClient, createWalletClient, http, parseEther, parseUnits, getAddress, decodeFunctionData, encodeFunctionData, keccak256, toHex, maxUint256 } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const BOT = fileURLToPath(new URL('..', import.meta.url));
const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const { ABI } = await import(join(ROOT, 'js/dlmm/abi.js'));
const { buildDistribution } = await import(join(ROOT, 'js/dlmm/strategy.js'));
const { liquidityParameters, swapPath } = await import(join(ROOT, 'js/dlmm/calls.js'));
const { priceFromId, feeToPercent } = await import(join(ROOT, 'js/dlmm/math.js'));

const TMP = mkdtempSync(join(tmpdir(), 'palantius-bot-e2e-'));
const FORK = process.env.FORK_RPC || 'http://127.0.0.1:8671';
const TOKEN = '123456:TESTTESTTESTTESTTESTTESTTESTTESTTEST';
const MASTER = '0x' + '6b'.repeat(32);
const USER = 1001, OTHER = 2002, GUSER = 3003, GROUP = -100777;
const CONFIRM_SEC = 12, ALERT_SEC = 3;
const WETH = getAddress('0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73');
const USDG = getAddress('0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168');
const NVDA = getAddress('0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC');
const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';
const USDG_HOLDER = getAddress('0x52e65B17fB6E5BA00Ed806f37Afcd2DaA50271Ca'); // the WETH/USDG 0.01% Uniswap v3 pool
const ACCOUNT0 = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const kids = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
const ok = (cond, what) => { if (!cond) throw new Error('FAILED: ' + what); passed++; console.log('  ok', what); };
function cleanup() { for (const k of kids) { try { k.kill('SIGTERM'); } catch {} } } // only the processes this test started
process.on('exit', cleanup);
process.on('SIGINT', () => process.exit(1));
const portFree = (port) => new Promise((res) => { const s = netServer(); s.unref(); s.once('error', () => res(false)); s.listen(port, '127.0.0.1', () => s.close(() => res(true))); });
const freePort = () => new Promise((res, rej) => { const s = netServer(); s.unref(); s.on('error', rej); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
async function anvilPort() {
  if (process.env.ANVIL_PORT) return Number(process.env.ANVIL_PORT);
  for (let p = 8750; p <= 8759; p++) if (await portFree(p)) return p;
  return freePort();
}
const P = { anvil: await anvilPort(), tg: await freePort(), bot: await freePort() };
/** a child process that resolves with its exit code and output */
const run = (cmd, args, opts) => new Promise((res) => {
  const c = spawn(cmd, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
  kids.push(c);
  let out = '';
  c.stdout.on('data', (d) => (out += d)); c.stderr.on('data', (d) => (out += d));
  c.on('close', (code) => res({ code, out }));
});

/* ------------------------------------------------------------------ test wallets (fresh, derived here) */
const derive = (label) => keccak256(toHex(`palantius-bot e2e/${label}`));
const whale = privateKeyToAccount(derive('whale'));
const dest = privateKeyToAccount(derive('dest')).address;
const DEPLOYER = privateKeyToAccount(derive('deployer')).address; // impersonated on the fork; its key is never used
const botKey = (id) => '0x' + createHmac('sha256', Buffer.from(MASTER.slice(2), 'hex')).update(`palantius-bot/wallet/v1/${id}/0`).digest('hex');
const expectedAddr = privateKeyToAccount(botKey(USER)).address;
for (const a of [whale.address, dest, expectedAddr, DEPLOYER]) if (a.toLowerCase() === ACCOUNT0.toLowerCase()) throw new Error('a test wallet is anvil account 0');

/* ------------------------------------------------------------------ the fork */
const rpcOnce = async (url, method, params = []) => (await (await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(15_000) })).json()).result;
const forkChain = Number(await rpcOnce(FORK, 'eth_chainId'));
if (forkChain !== 4663) throw new Error(`${FORK} answers as chain ${forkChain}, not Robinhood Chain (4663)`);
const T0 = Date.now();
const head = Number(await rpcOnce(FORK, 'eth_blockNumber'));
let liveGas = 20_000_000n; // 0.02 gwei, Robinhood Chain's usual base fee
try { liveGas = BigInt(await rpcOnce(FORK, 'eth_gasPrice')) || liveGas; } catch {}
console.log(`fork of Robinhood Chain via ${new URL(FORK).host} at block ${head - 20} (gas price ${Number(liveGas) / 1e9} gwei), ports ${JSON.stringify(P)}`);
const anvil = spawn('anvil', ['--fork-url', FORK, '--fork-block-number', String(head - 20), '--port', String(P.anvil), '--chain-id', '4663',
  '--compute-units-per-second', '40', '--retries', '10', '--fork-retry-backoff', '1500', '--timeout', '60000',
  '--gas-price', String(liveGas), '--block-base-fee-per-gas', String(liveGas), '--silent'], { stdio: 'ignore' });
kids.push(anvil);
const RPC = `http://127.0.0.1:${P.anvil}`;
const chain = { id: 4663, name: 'Robinhood Chain', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain, transport: http(RPC, { timeout: 120_000 }), pollingInterval: 300 });
const rpc = (method, params) => pub.request({ method, params });
for (let i = 0; ; i++) { try { if ((await pub.getChainId()) === 4663) break; } catch {} if (i > 80) throw new Error('anvil did not start'); await sleep(500); }
const ERC20 = ABI.ERC20, PAIR = ABI.LBPair, ROUTER_ABI = ABI.LBRouter, FACTORY_ABI = ABI.LBFactory, QUOTER_ABI = ABI.LBQuoter, LENS_ABI = ABI.PalantiusLens;
const read = (address, abi, functionName, args = []) => pub.readContract({ address, abi, functionName, args });

/* ------------------------------------------------------------------ Palantius on the fork */
// the launch's own script (LBFactory, the LBPair implementation, LBRouter, LBQuoter, PalantiusLens, WETH + USDG as quote
// assets, the 12 presets), from a copy of contracts/ so no record or broadcast file lands in the repo
console.log('deploy Palantius on the fork');
const CDIR = join(TMP, 'contracts');
for (const part of ['foundry.toml', 'remappings.txt', 'src', 'lib', 'out', 'cache', 'script/Deploy.s.sol', 'script/PalantiusDeploy.sol', 'script/PalantiusPresets.sol']) {
  cpSync(join(ROOT, '../contracts', part), join(CDIR, part), { recursive: true, preserveTimestamps: true });
}
mkdirSync(join(CDIR, 'deployments'), { recursive: true });
await rpc('anvil_setBalance', [DEPLOYER, toHex(parseEther('1'))]);
await rpc('anvil_impersonateAccount', [DEPLOYER]);
const forge = await run('forge', ['script', 'script/Deploy.s.sol:Deploy', '--rpc-url', RPC, '--sender', DEPLOYER, '--unlocked', '--broadcast', '--slow'],
  { cwd: CDIR, env: { ...process.env, DEPLOY_NAME: 'e2e', FOUNDRY_DISABLE_NIGHTLY_WARNING: '1' } });
await rpc('anvil_stopImpersonatingAccount', [DEPLOYER]);
if (forge.code !== 0) throw new Error(`the deploy failed:\n${forge.out.slice(-3000)}`);
const rec = JSON.parse(readFileSync(join(CDIR, 'deployments/e2e.json'), 'utf8'));
const FACTORY = getAddress(rec.factory), ROUTER = getAddress(rec.router), QUOTER = getAddress(rec.quoter), LENS = getAddress(rec.lens);
const DEP = {
  launched: true, e2e: true, note: 'bot e2e: Palantius deployed on a local anvil fork of Robinhood Chain, nothing on chain', chainId: 4663,
  factory: FACTORY, pairImplementation: getAddress(rec.pairImplementation), router: ROUTER, quoter: QUOTER, lens: LENS, wnative: getAddress(rec.wnative),
  multicall3: (await pub.getCode({ address: MULTICALL3 }))?.length > 2 ? MULTICALL3 : null, owner: rec.owner, feeRecipient: rec.feeRecipient, deployer: rec.deployer,
  protocolShare: rec.protocolShare, flashLoanFee: String(rec.flashLoanFee),
  presets: (await read(LENS, LENS_ABI, 'getPresets')).map((p) => ({
    binStep: Number(p.binStep), baseFactor: Number(p.baseFactor), filterPeriod: Number(p.filterPeriod), decayPeriod: Number(p.decayPeriod), reductionFactor: Number(p.reductionFactor),
    variableFeeControl: Number(p.variableFeeControl), protocolShare: Number(p.protocolShare), maxVolatilityAccumulator: Number(p.maxVolatilityAccumulator), isOpen: p.isOpen,
    baseFee: String(p.baseFee), maxFee: String(p.maxFee), baseFeePercent: feeToPercent(p.baseFee), maxFeePercent: feeToPercent(p.maxFee),
  })),
  quoteAssets: (await read(LENS, LENS_ABI, 'getQuoteAssets')).map((t) => ({ address: getAddress(t.token), symbol: t.symbol, decimals: Number(t.decimals) })),
};
const DEP_FILE = join(TMP, 'deployments.json');
writeFileSync(DEP_FILE, JSON.stringify(DEP, null, 2));
const BOT_ADDR = expectedAddr;
ok(getAddress(DEP.wnative) === WETH && DEP.quoteAssets.map((q) => `${q.symbol}:${q.decimals}`).join() === 'WETH:18,USDG:6' && DEP.presets.length === 12 && DEP.presets.every((p) => p.isOpen) && DEP.multicall3,
  `Palantius deployed on the fork by Deploy.s.sol: LBFactory ${FACTORY}, quote assets WETH and USDG (6 decimals), 12 open presets, Multicall3 present`);

const balOf = (ca, a) => read(ca, ERC20, 'balanceOf', [a]);
const ethOf = (a) => pub.getBalance({ address: a });
const pairInfo = (a, b, bs) => read(FACTORY, FACTORY_ABI, 'getLBPairInformation', [a, b, BigInt(bs)]);
const activeOf = async (pair) => Number(await read(pair, PAIR, 'getActiveId'));
const sharesOf = async (pair, who, lo, hi) => { const out = new Map(); for (let id = lo; id <= hi; id++) { const b = await read(pair, PAIR, 'balanceOf', [who, BigInt(id)]); if (b > 0n) out.set(id, b); } return out; };

const EIP1967 = new Set(['0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50', '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc', '0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103']);
/** USDG from a real holder (impersonated on the fork only) */
async function fundUsdg(who, amount) {
  await rpc('anvil_impersonateAccount', [USDG_HOLDER]);
  await rpc('anvil_setBalance', [USDG_HOLDER, toHex(parseEther('1'))]);
  const hc = createWalletClient({ account: USDG_HOLDER, chain, transport: http(RPC) });
  const h = await hc.writeContract({ address: USDG, abi: ERC20, functionName: 'transfer', args: [who, amount] });
  const rc = await pub.waitForTransactionReceipt({ hash: h });
  await rpc('anvil_stopImpersonatingAccount', [USDG_HOLDER]);
  if (rc.status !== 'success') throw new Error('the USDG transfer from the holder reverted');
}
/** writes an ERC-20 balance by finding its storage slot: the slots balanceOf(who) touches, tried one by one */
async function fund(token, who, amount) {
  const al = await rpc('eth_createAccessList', [{ to: token, data: encodeFunctionData({ abi: ERC20, functionName: 'balanceOf', args: [who] }) }, 'latest']);
  const keys = al.accessList.filter((e) => e.address.toLowerCase() === token.toLowerCase()).flatMap((e) => e.storageKeys);
  const want = '0x' + amount.toString(16).padStart(64, '0');
  for (const k of keys) {
    const old = await rpc('eth_getStorageAt', [token, k, 'latest']);
    if (EIP1967.has(k.toLowerCase())) continue; // the proxy's own beacon / implementation slots
    await rpc('anvil_setStorageAt', [token, k, want]);
    if ((await balOf(token, who).catch(() => null)) === amount) return k;
    await rpc('anvil_setStorageAt', [token, k, old]);
  }
  throw new Error(`no balance slot found for ${token}`);
}

/* ------------------------------------------------------------------ funding and warm-up (setup, while the fork is fresh) */
console.log('fund the test wallets (fork only)');
await fundUsdg(BOT_ADDR, parseUnits('2000', 6));
await fundUsdg(whale.address, parseUnits('150000', 6));
const nvdaSlot = await fund(NVDA, BOT_ADDR, parseEther('2'));
await rpc('anvil_setBalance', [whale.address, toHex(parseEther('100'))]);
// read now what the end of the test reads, so the fork never asks the RPC for state older than its history
await Promise.all([ethOf(dest), balOf(USDG, dest), balOf(WETH, dest), pub.getCode({ address: dest }), balOf(WETH, BOT_ADDR), balOf(NVDA, dest),
  pub.getTransactionCount({ address: whale.address }), read(USDG, ERC20, 'allowance', [whale.address, ROUTER]), read(NVDA, ERC20, 'allowance', [BOT_ADDR, ROUTER])]);

/* ------------------------------------------------------------------ a mock Telegram */
const queue = [], log = [], answers = [], setup = [];
let nextUpdate = 1, nextMsg = 100, failAnimation = false;
const msgs = new Map();
const buttonsOf = (rm) => (rm?.inline_keyboard || []).flat().map((b) => ({ text: b.text, data: b.callback_data, url: b.url }));
createServer(async (req, res) => {
  const reply = (result) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, result }));
  const m = /^\/bot([^/]+)\/(\w+)$/.exec(req.url);
  if (!m || m[1] !== TOKEN) return res.writeHead(401).end(JSON.stringify({ ok: false, description: 'Unauthorized' }));
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const buf = Buffer.concat(chunks), ctype = req.headers['content-type'] || '';
  let p = {};
  if (ctype.startsWith('multipart/form-data')) { // an upload (the /start clip): fields as values, files as { file, size }
    const fd = await new Request('http://x', { method: 'POST', headers: { 'content-type': ctype }, body: buf }).formData();
    p = { _multipart: true };
    for (const [k, v] of fd.entries()) {
      if (typeof v === 'string') { try { p[k] = /^[[{]/.test(v) ? JSON.parse(v) : v; } catch { p[k] = v; } }
      else p[k] = { file: true, name: v.name, size: v.size, type: v.type };
    }
  } else if (buf.length) p = JSON.parse(buf.toString());
  const record = (type, id, extra = {}) => { const e = { type, method: m[2], id, chat: p.chat_id, text: p.text ?? p.caption ?? '', buttons: buttonsOf(p.reply_markup), params: p, ...extra }; log.push(e); return e; };
  switch (m[2]) {
    case 'getMe': return reply({ id: 999, is_bot: true, first_name: 'Palantius', username: 'palantius_bot' });
    case 'getUpdates': {
      const end = Date.now() + Math.min(p.timeout || 0, 5) * 1000;
      const off = p.offset || 0;
      for (const u of queue) if (u.update_id < off) u.done = true;
      while (Date.now() < end && !queue.some((u) => !u.done && u.update_id >= off)) await sleep(40);
      return reply(queue.filter((u) => !u.done && u.update_id >= off));
    }
    case 'sendMessage': {
      const id = nextMsg++;
      msgs.set(id, { chat: p.chat_id, text: p.text, buttons: buttonsOf(p.reply_markup) });
      record('send', id);
      return reply({ message_id: id, chat: { id: p.chat_id }, text: p.text });
    }
    case 'sendAnimation': {
      if (failAnimation) { record('animation-refused', null); return res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: false, error_code: 400, description: 'Bad Request: wrong file identifier/HTTP URL specified' })); }
      const id = nextMsg++;
      msgs.set(id, { chat: p.chat_id, kind: 'animation', text: p.caption, buttons: buttonsOf(p.reply_markup) });
      record('animation', id, { animation: p.animation, uploaded: !!p.animation?.file, thumb: !!p.thumb?.file });
      return reply({ message_id: id, chat: { id: p.chat_id }, animation: { file_id: 'ANIM_FILE_ID_1' } });
    }
    case 'editMessageText': {
      const x = msgs.get(p.message_id);
      if (x) { x.text = p.text; x.buttons = buttonsOf(p.reply_markup); }
      record('edit', p.message_id);
      return reply(true);
    }
    case 'editMessageReplyMarkup': { const x = msgs.get(p.message_id); if (x) x.buttons = []; return reply(true); }
    case 'deleteMessage': log.push({ type: 'delete', id: p.message_id }); return reply(true);
    case 'answerCallbackQuery': answers.push(p.text || ''); return reply(true);
    case 'setMyCommands': case 'setMyDescription': case 'setMyShortDescription': case 'deleteWebhook': setup.push({ method: m[2], p }); return reply(true);
    default: return reply(true); // sendChatAction
  }
}).listen(P.tg, '127.0.0.1');

const chatOf = (from, type) => (type === 'private' ? { id: from, type } : { id: GROUP, type, title: 'Test group' });
const say = (text, from = USER, type = 'private') => queue.push({ update_id: nextUpdate++, message: { message_id: nextMsg++, from: { id: from, is_bot: false, first_name: 'T' }, chat: chatOf(from, type), date: Math.floor(Date.now() / 1000), text } });
const press = (msgId, data, from = USER) => {
  const x = msgs.get(msgId) || {};
  const type = x.chat === GROUP ? 'supergroup' : 'private';
  const body = x.kind === 'animation' ? { animation: { file_id: 'ANIM_FILE_ID_1' }, caption: x.text } : { text: x.text };
  queue.push({ update_id: nextUpdate++, callback_query: { id: String(nextUpdate), from: { id: from }, message: { message_id: msgId, chat: chatOf(from, type), ...body }, data } });
};
let cursor = 0;
/** the next bot message (sent or edited) that matches, after everything already read */
async function expect(re, ms = 120_000, what = String(re), types = ['send', 'edit', 'animation']) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    for (let i = cursor; i < log.length; i++) {
      const e = log[i];
      if (types.includes(e.type) && re.test(e.text)) { cursor = i + 1; return e; }
    }
    await sleep(80);
  }
  throw new Error(`no bot message matching ${what} within ${ms} ms. Last: ${log.slice(-3).map((e) => `[${e.type}] ${e.text}`).join(' || ')}`);
}
async function silence(ms = 2500) { const n = log.length; await sleep(ms); return log.length === n; }
const button = (e, re) => { const b = e.buttons.find((x) => re.test(x.text)); if (!b) throw new Error(`no button ${re} in [${e.buttons.map((x) => x.text).join(', ')}]`); return b.data; };
const strip = (t) => String(t).replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"');
const numIn = (re, t) => { const m = re.exec(strip(t)); if (!m) throw new Error(`no ${re} in: ${strip(t)}`); return Number(m[1].replace(/,/g, '')); };
const txHashes = (t) => [...t.matchAll(/robinhoodchain\.blockscout\.com\/tx\/(0x[0-9a-f]{64})/g)].map((m) => m[1]);
const lastTx = (t) => txHashes(t).at(-1);
const routerCall = async (hash) => { const tx = await pub.getTransaction({ hash }); return { tx, fn: getAddress(tx.to) === ROUTER ? decodeFunctionData({ abi: ROUTER_ABI, data: tx.input }).functionName : null }; };
const RESULT = /Swapped|Added liquidity|Removed|is open|Sent|refused|failed|moved|Not enough|did not|no longer|nothing|expired/i;
/** the gas a preview showed, in gas units at the base fee it was read at (the latest block: anvil mines only on a transaction) */
async function shownGas(text) {
  const m = /Gas: about ([\d.,]+) ETH/.exec(strip(text));
  if (!m) throw new Error(`no gas figure in: ${strip(text)}`);
  const cost = parseEther(m[1].replace(/,/g, ''));
  const fee = (await pub.getBlock()).baseFeePerGas;
  return Number(cost) / Number(fee);
}
const gasOf = async (hashes) => { let g = 0n; for (const h of hashes) g += (await pub.getTransactionReceipt({ hash: h })).gasUsed; return Number(g); };

/* ------------------------------------------------------------------ the bot */
const bot = spawn('node', [join(BOT, 'bot.mjs')], {
  env: {
    ...process.env, FEED: '0', TELEGRAM_API: `http://127.0.0.1:${P.tg}`, TELEGRAM_BOT_TOKEN: TOKEN, BOT_MASTER_KEY: MASTER, RPC, SEND_RPC: '', DEPLOYMENTS_FILE: DEP_FILE,
    DATA_DIR: join(TMP, 'data'), CONFIRM_SEC: String(CONFIRM_SEC), ALERT_SEC: String(ALERT_SEC), PORT: String(P.bot), RATE_PER_MIN: '400', MAX_ETH: '',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
kids.push(bot);
let botOut = '';
bot.stdout.on('data', (d) => (botOut += d));
bot.stderr.on('data', (d) => (botOut += d));
const nonce = (a) => pub.getTransactionCount({ address: a });
const users = () => { try { return JSON.parse(readFileSync(join(TMP, 'data/users.json'), 'utf8')).users; } catch { return {}; } };

try {
  console.log('setup');
  for (let i = 0; i < 100 && !setup.some((s) => s.method === 'setMyShortDescription'); i++) await sleep(100);
  const cmds = JSON.parse(readFileSync(join(BOT, 'commands.json'), 'utf8'));
  const priv = setup.find((s) => s.method === 'setMyCommands' && s.p.scope?.type === 'all_private_chats');
  const grp = setup.find((s) => s.method === 'setMyCommands' && s.p.scope?.type === 'all_group_chats');
  ok(priv?.p.commands.length === 16 && priv.p.commands.some((c) => c.command === 'agent') && grp?.p.commands.map((c) => c.command).join() === 'pools,pool,help', 'setMyCommands: 16 private commands (with /agent), groups get pools, pool, help');
  ok(cmds.short_description.length <= 120 && cmds.short_description.includes('palantius.app') && cmds.description.length <= 512, 'description and short description fit Telegram and name palantius.app');
  ok(/Robinhood Chain/.test(cmds.description) && /send it ETH on Robinhood Chain/.test(cmds.description) && /capped at 1 ETH/.test(cmds.description), 'the description: Robinhood Chain, fund with ETH, 1 ETH safety cap');

  console.log('start');
  say('/start');
  const start = await expect(/Your wallet/, 90_000, '/start');
  const clip = readFileSync(join(BOT, 'assets/start.mp4'));
  ok(start.type === 'animation' && start.uploaded && start.thumb && start.params.animation.size === clip.length && start.params.animation.type === 'video/mp4', '/start sends the clip with sendAnimation (bot/assets/start.mp4 uploaded, with its thumbnail)');
  ok(Number(start.params.width) === 960 && Number(start.params.height) === 542 && Number(start.params.duration) === 6 && start.params.parse_mode === 'HTML', 'the upload says 960x542, 6 s, and the caption is HTML');
  ok(strip(start.text).length <= 1024 && start.params.reply_markup.inline_keyboard.length === 3, 'the welcome fits one caption (1024 characters) and carries the menu');
  const addr = getAddress(/<code>(0x[0-9a-fA-F]{40})<\/code>/.exec(start.text)[1]);
  ok(addr === expectedAddr, `the wallet is HMAC(master, palantius-bot/wallet/v1/<id>/0) (${addr}), the same derivation as before the move`);
  ok(/Balance: 0 ETH/.test(start.text) && /Your wallet<\/b> · Robinhood Chain/.test(start.text) && /send ETH on Robinhood Chain \(chain id 4663\)/.test(start.text) && /capped at 1 ETH/.test(start.text),
    '/start shows the ETH balance (0), how to fund it with ETH on Robinhood Chain (chain id 4663) and the 1 ETH safety cap');
  ok(['Swap', 'Add liquidity', 'Remove', 'Pools', 'Positions', 'Wallet', 'Create a pool', 'Alerts', 'Help'].every((t) => start.buttons.some((b) => b.text === t)), 'the menu: Swap, Add liquidity, Remove, Pools, Positions, Wallet, Create a pool, Alerts, Help');
  say('/start');
  const again = await expect(/Your wallet/, 60_000, 'second /start');
  ok(again.type === 'animation' && again.animation === 'ANIM_FILE_ID_1' && !again.uploaded, 'the second /start reuses the cached file_id (no upload)');
  await sleep(700);
  ok(JSON.parse(readFileSync(join(TMP, 'data/users.json'), 'utf8')).meta.startAnimation === 'ANIM_FILE_ID_1', 'the file_id is kept in the store (meta startAnimation)');
  press(again.id, 'm:pools');
  ok((await expect(/Palantius pools/, 60_000)).type === 'send', 'a menu button on the animation opens its view as a new message');
  press(again.id, 'm:menu');
  ok((await expect(/Your wallet/, 60_000)).type === 'animation', 'Menu sends the animation menu again');
  failAnimation = true;
  say('/start');
  const fb = await expect(/Your wallet/, 60_000, 'fallback /start', ['send']);
  ok(fb.buttons.some((b) => b.text === 'Swap') && log.some((x) => x.type === 'animation-refused'), 'when sendAnimation fails, /start falls back to the text welcome with the menu');
  failAnimation = false;
  say('/help');
  const help = await expect(/Every move of money/, 60_000, '/help');
  ok(/\/swap 0\.1 ETH USDG/.test(help.text) && /\/pool NVDA\/USDG/.test(help.text) && /\/create TSLA WETH 25 0\.24/.test(help.text) && /ETH and WETH are one here/.test(help.text), '/help gives Robinhood Chain examples (ETH/USDG, NVDA/USDG, TSLA/WETH)');

  console.log('fund the wallet with ETH (fork only)');
  await rpc('anvil_setBalance', [addr, toHex(parseEther('3'))]);
  ok((await balOf(USDG, addr)) === parseUnits('2000', 6) && (await balOf(NVDA, addr)) === parseEther('2'), `the wallet holds 2,000 USDG (from the WETH/USDG pool, impersonated) and 2 NVDA (balance slot ${nvdaSlot.slice(0, 10)}…)`);
  say('/wallet');
  let w = await expect(/Your wallet/);
  ok(/ETH: <b>3 ETH<\/b>/.test(w.text) && /USDG  2,000/.test(w.text) && /NVDA  2/.test(w.text) && /on Robinhood Chain \(chain id 4663\)/.test(w.text), '/wallet shows 3 ETH, 2,000 USDG and 2 NVDA');

  console.log('create ETH / USDG');
  const open = (await read(FACTORY, FACTORY_ABI, 'getOpenBinSteps')).map(Number);
  let step = null;
  for (const bs of [25, ...open.filter((s) => s !== 25)]) { if (open.includes(bs) && (await pairInfo(WETH, USDG, bs)).LBPair === '0x0000000000000000000000000000000000000000') { step = bs; break; } }
  ok(step !== null, `getLBPairInformation: no WETH/USDG pool at bin step ${step} yet, so the test creates it`);
  say('/create');
  let e = await expect(/Create a pool<\/b> · step 1 of 4/);
  ok(/like TSLA/.test(e.text) && /\/create TSLA WETH 25 0\.24/.test(e.text), 'step 1 shows a stock example');
  say('ETH');
  e = await expect(/step 2 of 4/);
  ok(e.buttons.some((b) => b.text === 'USDG') && !e.buttons.some((b) => b.text === 'ETH' || b.text === 'WETH'), 'the quote asset offered for ETH: USDG (WETH is ETH itself)');
  press(e.id, button(e, /^USDG$/));
  e = await expect(/step 3 of 4/);
  ok(e.buttons.filter((b) => b.data?.startsWith('cr:b:')).length === open.length, `every open bin step is a button (${open.length})`);
  press(e.id, button(e, new RegExp(`^${step} · `)));
  e = await expect(/step 4 of 4/);
  ok(/how many USDG for 1 ETH/.test(e.text), 'step 4 asks for USDG per ETH');
  say('1455');
  let card = await expect(/Create ETH \/ USDG/, 60_000);
  const openId = numIn(/Opening bin: (\d+)/, card.text);
  const shown = numIn(/Opening bin: \d+, at ([\d.,]+) USDG per ETH/, card.text);
  ok(Math.abs(shown - priceFromId(openId, step, 18, 6)) < 0.01 && Math.abs(shown / 1455 - 1) < step / 10000, `the review shows the opening bin's real price (${shown} for 1455 typed, bin ${openId})`);
  ok(/cannot be created again at bin step/.test(card.text) && /only trades move its price/.test(card.text) && /Gas: about [\d.]+ ETH/.test(card.text), 'the review says the pair cannot be created again at this bin step and only trades move its price');
  press(card.id, button(card, /Confirm create/));
  let res = await expect(RESULT, 120_000);
  ok(/ETH \/ USDG is open/.test(res.text), 'Confirm creates ETH / USDG');
  const pool = getAddress(/<code>(0x[0-9a-fA-F]{40})<\/code>/.exec(res.text)[1]);
  const info = await pairInfo(WETH, USDG, step);
  ok(getAddress(info.LBPair) === pool && (await activeOf(pool)) === openId, 'LBFactory has the pair at that bin step, opened at the shown bin');
  ok(getAddress(await read(pool, PAIR, 'getTokenX')) === WETH && getAddress(await read(pool, PAIR, 'getTokenY')) === USDG, 'tokenX is WETH, tokenY is USDG');
  ok(res.text.includes(`https://palantius.app/pool/${pool}`) && /robinhoodchain\.blockscout\.com\/tx\/0x/.test(res.text), 'the reply links the pool page on the site and the transaction on Robinhood Chain\'s Blockscout');
  const createResult = res;
  say(`/create WETH USDG ${step} 1460`);
  ok(/already exists at bin step/.test((await expect(/already exists|Create ETH/, 60_000)).text), 'a second create at the same bin step is refused (one pair per bin step), WETH typed as ETH');

  console.log('add: native ETH + USDG, Curve');
  press(createResult.id, button(createResult, /Add the first liquidity/));
  e = await expect(/Add liquidity<\/b> · step 2 of 4/);
  say('1.5 ETH 100 USDG');
  ok(/capped at 1 ETH/.test((await expect(/capped|step 3 of 4/, 60_000)).text), 'a 1.5 ETH deposit is refused by the safety cap (1 ETH)');
  say('0.2 ETH 300 USDG');
  e = await expect(/step 3 of 4/, 60_000);
  press(e.id, button(e, /^Curve$/));
  e = await expect(/step 4 of 4/);
  press(e.id, button(e, /^10$/));
  card = await expect(/Add liquidity to ETH \/ USDG/, 60_000);
  ok(/Deposit: <b>0\.2 ETH \+ 300 USDG<\/b>/.test(card.text) && /Shape: <b>Curve<\/b>, 10 bins each side/.test(card.text) && /Bins: <b>21<\/b>/.test(card.text), 'the preview: 0.2 ETH + 300 USDG, Curve, 10 bins each side, 21 bins');
  const worth = numIn(/Worth about ([\d.]+) ETH \(cap 1 ETH\)/, card.text);
  ok(/Range: <b>[\d.,]+ to [\d.,]+<\/b> USDG per ETH/.test(card.text) && Math.abs(worth - (0.2 + 300 / shown)) < 0.002, `the preview shows the price range and the value against the cap (${worth} ETH: 0.2 ETH + 300 USDG at the pool's opening price)`);
  ok(/a first transaction that approves/.test(card.text), 'the preview names the exact-amount approval (USDG)');
  press(card.id, button(card, /Confirm deposit/));
  res = await expect(RESULT, 120_000);
  ok(/Added liquidity to ETH \/ USDG/.test(res.text) && /in 21 bins/.test(res.text), 'Confirm adds liquidity in 21 bins');
  let call = await routerCall(lastTx(res.text));
  ok(call.fn === 'addLiquidityNATIVE' && call.tx.value === parseEther('0.2'), 'it went through addLiquidityNATIVE with 0.2 ETH as the value');
  let held = await sharesOf(pool, addr, openId - 10, openId + 10);
  ok(held.size === 21, 'the wallet holds pool shares in all 21 bins');
  const [wethLeft, usdgAllow] = [await balOf(WETH, addr), await read(USDG, ERC20, 'allowance', [addr, ROUTER])];
  // the pair refunds what the price bin did not take as the token itself: a few wei of WETH at most
  ok(wethLeft < 1_000_000n && usdgAllow === 0n, `the ETH went in as ETH (WETH left: ${wethLeft} wei of rounding dust) and the USDG approval was exact (allowance back to 0)`);

  console.log('add: one-sided USDG, Spot');
  say(`/add ETH/USDG 90 USDG spot 5`);
  card = await expect(/Add liquidity to ETH \/ USDG/, 60_000);
  ok(/Deposit: <b>0 ETH \+ 90 USDG<\/b>/.test(card.text) && /Shape: <b>Spot<\/b>, 5 bins each side/.test(card.text) && /Bins: <b>6<\/b>/.test(card.text), 'one line: 90 USDG Spot, 6 bins (the price bin and 5 below; USDG only goes at and below the price)');
  press(card.id, button(card, /Confirm deposit/));
  res = await expect(RESULT, 120_000);
  ok(/Added liquidity to ETH \/ USDG/.test(res.text) && /0 ETH \+ 90 USDG|0 ETH \+ 89\.9/.test(res.text), 'Confirm adds the one-sided USDG deposit');
  call = await routerCall(lastTx(res.text));
  ok(call.fn === 'addLiquidityNATIVE' && call.tx.value === 0n, 'a one-sided quote deposit in an ETH pool still uses addLiquidityNATIVE, with value 0');
  held = await sharesOf(pool, addr, openId - 10, openId + 10);
  ok(held.size === 21 && (await read(USDG, ERC20, 'allowance', [addr, ROUTER])) === 0n, 'still 21 bins (the 6 overlap the first range), approval exact again');

  console.log('swap ETH -> USDG');
  say('/swap 1.5 ETH USDG');
  ok(/capped at 1 ETH/.test((await expect(/capped|Swap 1\.5/, 60_000)).text), 'a 1.5 ETH swap is refused by the safety cap');
  const ain = parseEther('0.05');
  say('/swap 0.05 ETH USDG');
  card = await expect(/Swap 0\.05 ETH for USDG/, 60_000);
  const qa = await read(QUOTER, QUOTER_ABI, 'findBestPathFromAmountIn', [[WETH, USDG], ain]);
  const outA = qa.amounts[1], feeA = qa.fees[0];
  const shownOut = numIn(/You get about ([\d.,]+) USDG/, card.text);
  ok(Math.abs(shownOut - Number(outA) / 1e6) < 0.0002, `the preview shows the quoter's amount out (${shownOut} USDG for 0.05 ETH)`);
  const shownFee = numIn(/Pool fee: ([\d.]+)%/, card.text), shownFeeAmt = numIn(/Pool fee: [\d.]+% \(([\d.]+) ETH\)/, card.text);
  const preset = DEP.presets.find((x) => Number(x.binStep) === step);
  const feeAmt = Number((ain * feeA) / 10n ** 18n) / 1e18;
  ok(Math.abs(shownFee - Number(feeA) / 1e16) < 0.0011 && Math.abs(shownFeeAmt - feeAmt) / feeAmt < 0.002, `the preview's fee matches the quoter (${shownFee}%, ${shownFeeAmt} ETH)`);
  ok(feeA >= BigInt(preset.baseFee) && feeA <= BigInt(preset.maxFee), `the fee sits between the preset's base and max fee (${preset.baseFeePercent}% to ${preset.maxFeePercent}%)`);
  const price128 = await read(pool, PAIR, 'getPriceFromId', [await activeOf(pool)]);
  const spotOut = ((ain - (ain * feeA) / 10n ** 18n) * price128) >> 128n;
  ok(Number(qa.virtualAmountsWithoutSlippage[1]) / Number(spotOut) > 0.99 && Number(qa.virtualAmountsWithoutSlippage[1]) / Number(spotOut) < 1.01 && outA <= qa.virtualAmountsWithoutSlippage[1], 'fee math: (0.05 ETH - fee) x the active price matches the quoter, and the fill is not above it');
  ok(/Minimum: [\d.,]+ USDG \(0\.5% slippage\)/.test(card.text) && /Price impact:/.test(card.text) && /Route: ETH > USDG/.test(card.text), 'the preview shows the minimum (0.5% slippage), price impact and route');
  const swapGasShown = await shownGas(card.text);
  let u0 = await balOf(USDG, addr);
  press(card.id, button(card, /Confirm swap/));
  res = await expect(RESULT, 120_000);
  ok(/Swapped 0\.05 ETH for [\d.,]+ USDG/.test(res.text), 'Confirm swaps 0.05 ETH for USDG');
  ok((await balOf(USDG, addr)) - u0 === outA, 'the wallet got exactly the quoted USDG');
  call = await routerCall(lastTx(res.text));
  ok(call.fn === 'swapExactNATIVEForTokens' && call.tx.value === ain, 'through swapExactNATIVEForTokens with 0.05 ETH as the value');
  let used = await gasOf([lastTx(res.text)]);
  ok(swapGasShown >= used && swapGasShown <= used * 1.6 && call.tx.gas >= BigInt(used), `the preview's gas is the node's estimate plus the margin (${Math.round(swapGasShown)} shown, ${used} used, limit ${call.tx.gas})`);

  console.log('swap USDG -> ETH (buttons)');
  say('/swap');
  e = await expect(/Swap<\/b> · step 1 of 3/);
  press(e.id, button(e, /^USDG$/));
  e = await expect(/step 2 of 3/);
  press(e.id, button(e, /^ETH$/));
  e = await expect(/step 3 of 3/);
  say('30');
  card = await expect(/Swap 30 USDG for ETH/, 60_000);
  const qb = await read(QUOTER, QUOTER_ABI, 'findBestPathFromAmountIn', [[USDG, WETH], parseUnits('30', 6)]);
  ok(Math.abs(numIn(/You get about ([\d.,]+) ETH/, card.text) - Number(qb.amounts[1]) / 1e18) < 0.00002 && /lets the router take exactly this much USDG/.test(card.text), 'the preview matches the quoter and names the exact USDG approval');
  const approveSwapShown = await shownGas(card.text);
  const h0 = await ethOf(addr);
  press(card.id, button(card, /Confirm swap/));
  res = await expect(RESULT, 120_000);
  ok(/Swapped 30 USDG for [\d.,]+ ETH/.test(res.text) && /The approval/.test(res.text), 'Confirm approves, then swaps 30 USDG for ETH');
  const swapHash = lastTx(res.text);
  call = await routerCall(swapHash);
  const appr = txHashes(res.text);
  let gasSpent = 0n;
  for (const h of appr) { const rc = await pub.getTransactionReceipt({ hash: h }); gasSpent += rc.gasUsed * rc.effectiveGasPrice; }
  ok(call.fn === 'swapExactTokensForNATIVE', 'through swapExactTokensForNATIVE');
  ok((await ethOf(addr)) - h0 + gasSpent === qb.amounts[1], 'the wallet got exactly the quoted ETH (after gas)');
  ok((await read(USDG, ERC20, 'allowance', [addr, ROUTER])) === 0n, 'the approval was for exactly 30 USDG');
  used = await gasOf(appr);
  ok(appr.length === 2 && approveSwapShown >= used && approveSwapShown <= used * 1.6, `the preview's gas covers the approval and the swap from node estimates, the swap estimated before its approval (${Math.round(approveSwapShown)} shown, ${used} used)`);

  console.log('pool card, pools, positions');
  say('/pool WETH/USDG');
  card = await expect(/ETH \/ USDG<\/b> · bin step/, 60_000);
  ok(/Price: <b>[\d.,]+<\/b> USDG per ETH/.test(card.text) && /Fee now: [\d.]+% \(base [\d.]+%; 5% of each fee goes to the protocol\)/.test(card.text), '/pool WETH/USDG finds the ETH / USDG card: the price and the fee now (base, 5% protocol share)');
  ok(/Bins near the price/.test(card.text) && /<code>[▁▂▃▄▅▆▇█·]*\[[▁▂▃▄▅▆▇█]\][▁▂▃▄▅▆▇█·]*<\/code>/.test(card.text) && card.text.includes(`palantius.app/pool/${pool}`) && card.text.includes(`robinhoodchain.blockscout.com/address/${pool}`), 'it draws the bins near the price with the price bin in [ ], and links the pool page and Blockscout');
  ok(['Swap', 'Add liquidity', 'Remove', 'Pool page', 'Refresh'].every((t) => card.buttons.some((b) => b.text === t)), 'card buttons: Swap, Add liquidity, Remove, Pool page, Refresh');
  press(card.id, button(card, /^Refresh$/));
  ok((await expect(/ETH \/ USDG<\/b> · bin step/, 60_000)).type === 'edit', 'Refresh redraws the card in place');
  say('/pools');
  e = await expect(/Palantius pools/, 60_000);
  ok(/Biggest by liquidity/.test(e.text) && /Newest/.test(e.text) && e.buttons.some((b) => b.data === `p:${pool}`), '/pools lists the biggest and the newest, with the new pool as a button');
  ok(/ETH \/ USDG<\/b> · bin step \d+\n.*liquidity [\d.,]+ USDG \(about [\d.,]+ ETH\)/.test(e.text), '/pools shows the liquidity the bot just added in USDG and ETH (the pool list is read fresh after a transaction)');
  say('/positions');
  e = await expect(/Your positions/, 60_000);
  ok(/ETH \/ USDG<\/b> · bin step \d+ · In range/.test(e.text) && /\(21 bins\)/.test(e.text) && /Holds: [\d.,]+ ETH \+ [\d.,]+ USDG/.test(e.text) && /Value: [\d.,]+ USDG \(about [\d.,]+ ETH\)/.test(e.text), '/positions: In range, 21 bins, amounts and value');

  console.log('range alerts');
  say('/alerts on');
  ok(/Range alerts are on/.test((await expect(/Range alerts/)).text), '/alerts on');
  // a second wallet (fresh, derived here) adds wide liquidity, then pushes the price up and out of the bot user's range
  const wc = createWalletClient({ account: whale, chain, transport: http(RPC) });
  const wsend = async (args) => { const h = await wc.writeContract({ gas: 30_000_000n, ...args }); const rc = await pub.waitForTransactionReceipt({ hash: h }); if (rc.status !== 'success') throw new Error('whale tx reverted'); return rc; };
  const dl = () => BigInt(Math.floor(Date.now() / 1000) + 3600 * 24 * 365);
  await wsend({ address: USDG, abi: ERC20, functionName: 'approve', args: [ROUTER, maxUint256] });
  const act0 = await activeOf(pool);
  const wdist = buildDistribution({ strategy: 'spot', activeId: act0, binsLeft: 60, binsRight: 60, amountX: parseEther('20'), amountY: parseUnits('30000', 6) });
  await wsend({ address: ROUTER, abi: ROUTER_ABI, functionName: 'addLiquidityNATIVE', args: [liquidityParameters({ tokenX: WETH, tokenY: USDG, binStep: step, amountX: parseEther('20'), amountY: parseUnits('30000', 6), distribution: wdist, to: whale.address, deadline: dl(), idSlippage: 5 })], value: parseEther('20') });
  const mine = [...(await sharesOf(pool, addr, act0 - 15, act0 + 15)).keys()];
  const lo = Math.min(...mine), hi = Math.max(...mine);
  let n = 0;
  while ((await activeOf(pool)) <= hi && n++ < 40) await wsend({ address: ROUTER, abi: ROUTER_ABI, functionName: 'swapExactTokensForNATIVE', args: [parseUnits('1500', 6), 0n, swapPath([USDG, WETH], [step]), whale.address, dl()] });
  ok((await activeOf(pool)) > hi, `the second wallet pushed the price above the range (bin ${await activeOf(pool)} > ${hi})`);
  e = await expect(/left your range/, 60_000);
  ok(e.chat === USER && /above your range/.test(e.text) && /earns no fees/.test(e.text) && / UTC\./.test(e.text), 'the bot DMs that ETH / USDG left the range (above it, earns no fees), timed in UTC');
  n = 0;
  while ((await activeOf(pool)) > hi && n++ < 60) await wsend({ address: ROUTER, abi: ROUTER_ABI, functionName: 'swapExactNATIVEForTokens', args: [0n, swapPath([WETH, USDG], [step]), whale.address, dl()], value: parseEther('0.2') });
  const back = await activeOf(pool);
  ok(back >= lo && back <= hi, `swaps the other way bring the price back into the range (bin ${back})`);
  e = await expect(/back in your range/, 60_000);
  ok(e.chat === USER && /earns fees again/.test(e.text), 'the bot DMs that it is back in range');
  say('/swap 2000 USDG ETH');
  ok(/capped at 1 ETH/.test((await expect(/capped|Swap 2,?000/, 60_000)).text), 'a 2,000 USDG swap (about 1.37 ETH through the quoter) is refused by the safety cap');

  console.log('remove 50% and 100%');
  const before = await sharesOf(pool, addr, lo, hi);
  say('/remove ETH/USDG 50%');
  card = await expect(/Remove 50% of your liquidity/, 60_000);
  ok(/You get about [\d.,]+ ETH \+ [\d.,]+ USDG/.test(strip(card.text)) && /lets the router move your pool shares/.test(card.text), 'the preview: amounts out and the shares approval');
  const removeShown = await shownGas(card.text);
  press(card.id, button(card, /Confirm remove/));
  res = await expect(RESULT, 120_000);
  ok(/Removed 50%/.test(res.text) && /The approval/.test(res.text), 'Confirm approves the router for the shares, then removes 50%');
  call = await routerCall(lastTx(res.text));
  ok(call.fn === 'removeLiquidityNATIVE', 'through removeLiquidityNATIVE (the ETH side comes back as ETH)');
  used = await gasOf(txHashes(res.text));
  ok(removeShown >= used && removeShown <= used * 1.6, `the removal's gas is node-estimated before the shares approval (${Math.round(removeShown)} shown, ${used} used)`);
  const after = await sharesOf(pool, addr, lo, hi);
  ok([...before].every(([id, b]) => after.get(id) === b - (b * 50n) / 100n), 'every bin kept exactly half its shares');
  ok((await balOf(WETH, addr)) === wethLeft && (await read(pool, PAIR, 'isApprovedForAll', [addr, ROUTER])), 'the ETH side came back as ETH (no new WETH in the wallet); the router may move the shares');
  say('/remove');
  e = await expect(/Remove liquidity<\/b>\nWhich pool/, 60_000);
  press(e.id, button(e, /^ETH\/USDG/));
  e = await expect(/How much of it/, 60_000);
  press(e.id, button(e, /^100%$/));
  card = await expect(/Remove 100% of your liquidity/, 60_000);
  ok(!/lets the router move/.test(card.text), 'no second approval for the shares');
  press(card.id, button(card, /Confirm remove/));
  res = await expect(RESULT, 120_000);
  ok(/Removed 100%/.test(res.text) && (await sharesOf(pool, addr, lo - 5, hi + 5)).size === 0, 'Confirm removes the rest: no shares left');
  await sleep(800);
  ok(!users()[String(USER)]?.pos?.[pool], 'the bot forgets the range of a fully removed position');

  console.log('NVDA / USDG: create, add Bid-Ask, remove (no ETH side)');
  let nvStep = null;
  for (const bs of [25, ...open.filter((s) => s !== 25)]) { if ((await pairInfo(NVDA, USDG, bs)).LBPair === '0x0000000000000000000000000000000000000000') { nvStep = bs; break; } }
  say(`/create NVDA USDG ${nvStep} 177.5`);
  card = await expect(/Create NVDA \/ USDG/, 60_000);
  ok(Math.abs(numIn(/at ([\d.,]+) USDG per NVDA/, card.text) / 177.5 - 1) < nvStep / 10000, 'one line create: NVDA / USDG opening near 177.5');
  press(card.id, button(card, /Confirm create/));
  res = await expect(RESULT, 120_000);
  const nvPool = getAddress(/<code>(0x[0-9a-fA-F]{40})<\/code>/.exec(res.text)[1]);
  ok(/NVDA \/ USDG is open/.test(res.text), 'NVDA / USDG is open');
  say(`/add ${nvPool} 0.2 NVDA 40 USDG bidask 5`);
  card = await expect(/Add liquidity to NVDA \/ USDG/, 60_000);
  ok(/Shape: <b>Bid-Ask<\/b>, 5 bins each side/.test(card.text) && /Bins: <b>11<\/b>/.test(card.text) && /two first transactions/.test(card.text), 'the preview: Bid-Ask, 11 bins, two exact approvals');
  const nvWorth = numIn(/Worth about ([\d.]+) ETH \(cap 1 ETH\)/, card.text);
  ok(nvWorth > 0.03 && nvWorth < 0.08, `both sides are valued in ETH through Palantius (NVDA via USDG, USDG via ETH / USDG): ${nvWorth} ETH`);
  const depositShown = await shownGas(card.text);
  press(card.id, button(card, /Confirm deposit/));
  res = await expect(RESULT, 120_000);
  ok(/Added liquidity to NVDA \/ USDG/.test(res.text) && /in 11 bins/.test(res.text), 'Confirm adds NVDA and USDG in 11 bins');
  call = await routerCall(lastTx(res.text));
  ok(call.fn === 'addLiquidity' && call.tx.value === 0n, 'through addLiquidity (no ETH involved)');
  ok((await read(USDG, ERC20, 'allowance', [addr, ROUTER])) === 0n && (await read(NVDA, ERC20, 'allowance', [addr, ROUTER])) === 0n, 'both approvals were exact');
  // the two approvals are the wallet's transactions in the two blocks before the deposit (anvil mines one per block)
  const depRc = await pub.getTransactionReceipt({ hash: lastTx(res.text) });
  const mined = [lastTx(res.text)];
  for (const bn of [depRc.blockNumber - 1n, depRc.blockNumber - 2n]) for (const tx of (await pub.getBlock({ blockNumber: bn, includeTransactions: true })).transactions) if (getAddress(tx.from) === addr) mined.push(tx.hash);
  used = await gasOf(mined);
  ok(mined.length === 3 && depositShown >= used && depositShown <= used * 1.6, `the deposit's gas is node-estimated before both approvals (${Math.round(depositShown)} shown, ${used} used by the 2 approvals and the deposit)`);
  say('/remove NVDA/USDG 100%');
  card = await expect(/Remove 100% of your liquidity/, 60_000);
  press(card.id, button(card, /Confirm remove/));
  res = await expect(RESULT, 120_000);
  call = await routerCall(lastTx(res.text));
  ok(/Removed 100%/.test(res.text) && call.fn === 'removeLiquidity', 'Confirm removes it through removeLiquidity');
  ok((await balOf(NVDA, addr)) >= parseEther('2') - 10n ** 6n, 'the NVDA came back (rounding dust at most)');

  console.log('bad inputs');
  say('/withdraw 0.1 ETH 0x1234');
  ok(/not a Robinhood Chain address/.test((await expect(/address/)).text), 'a bad withdraw address is refused');
  say(`/withdraw 0.1 ETH ${ROUTER}`);
  ok(/contract address/.test((await expect(/contract/, 60_000)).text), 'withdrawing to the router is refused');
  say(`/withdraw 0.1 ETH ${pool}`);
  ok(/contract address/.test((await expect(/contract/, 60_000)).text), 'withdrawing to a pool is refused');
  say(`/withdraw 0.1 ETH ${addr}`);
  ok(/this bot wallet itself/.test((await expect(/bot wallet/, 60_000)).text), 'withdrawing to the bot wallet itself is refused');
  say('/swap 0.1 ETH NOPE999');
  ok(/No listed token is called NOPE999/.test((await expect(/NOPE999/)).text), 'an unknown token is refused');
  say('/add ETH/USDG 1 NVDA');
  ok(/This pool takes ETH and USDG/.test((await expect(/takes/, 60_000)).text), 'a deposit of a token the pool does not hold is refused');
  say('/slippage 50');
  ok(/0\.1 to 10/.test((await expect(/0\.1 to 10/)).text), 'a slippage over 10% is refused');
  say('/slippage 1');
  ok(/Slippage set to 1%/.test((await expect(/Slippage set/)).text), '/slippage 1 sets 1%');

  console.log('double tap, other user, expiry');
  say('/swap 0.01 ETH USDG');
  card = await expect(/Swap 0\.01 ETH for USDG/, 60_000);
  ok(/1% slippage/.test(card.text), 'the new slippage is used');
  let n0 = await nonce(addr);
  const okData = button(card, /Confirm/);
  press(card.id, okData); press(card.id, okData);
  await expect(/Swapped|already confirmed/, 120_000); await expect(/Swapped|already confirmed/, 120_000);
  await sleep(1500);
  ok((await nonce(addr)) === n0 + 1, 'a double tap on Confirm sends exactly one transaction');
  ok(log.filter((x) => /already confirmed/.test(x.text)).length === 1, 'the second tap is told it already ran');
  say('/swap 0.01 ETH USDG');
  card = await expect(/Swap 0\.01 ETH for USDG/, 60_000);
  n0 = await nonce(addr);
  press(card.id, button(card, /Confirm/), OTHER);
  ok(/expired/.test((await expect(/expired|Swapped/)).text), "another user's tap on Confirm does nothing");
  say('/swap 0.01 ETH USDG');
  card = await expect(/Swap 0\.01 ETH for USDG/, 60_000);
  await sleep((CONFIRM_SEC + 1) * 1000);
  press(card.id, button(card, /Confirm/));
  ok(/That confirmation expired/.test((await expect(/expired|Swapped/)).text), 'a Confirm pressed after it expired is refused');
  await sleep(1000);
  ok((await nonce(addr)) === n0, 'no transaction from the other user or the expired Confirm');

  console.log('withdraw, export');
  const d0 = await ethOf(dest);
  say(`/withdraw 0.1 ETH ${dest}`);
  card = await expect(/Withdraw 0\.1 ETH/, 60_000);
  ok(/cannot be undone/.test(card.text) && /Gas: about [\d.]+ ETH/.test(card.text), 'the withdraw preview warns and shows gas');
  press(card.id, button(card, /Confirm withdraw/));
  ok(/Sent 0\.1 ETH/.test((await expect(RESULT, 120_000)).text) && (await ethOf(dest)) - d0 === parseEther('0.1'), '/withdraw 0.1 ETH sends exactly 0.1 ETH');
  const du = await balOf(USDG, dest);
  say(`/withdraw 10 USDG ${dest}`);
  card = await expect(/Send 10 USDG/, 60_000);
  ok(/Gas is paid in ETH/.test(card.text), 'a token withdrawal says gas is paid in ETH');
  press(card.id, button(card, /Confirm send/));
  ok(/Sent 10 USDG/.test((await expect(RESULT, 120_000)).text) && (await balOf(USDG, dest)) - du === parseUnits('10', 6), '/withdraw 10 USDG sends exactly 10 USDG');
  say('/export');
  card = await expect(/Show the private key/);
  press(card.id, button(card, /Show the key/));
  const keyMsg = await expect(/Private key of/);
  const key = /<code>(0x[0-9a-f]{64})<\/code>/.exec(keyMsg.text)[1];
  ok(privateKeyToAccount(key).address === addr && /tg-spoiler/.test(keyMsg.text) && /deletes itself in 60 seconds/.test(keyMsg.text), '/export shows this wallet\'s key under a spoiler, deleted after 60 seconds');
  ok(/supports Robinhood Chain \(chain id 4663\)/.test((await expect(/The key is in the next message/)).text), '/export says to import the key into a wallet that supports Robinhood Chain');
  say(`/withdraw all ETH ${dest}`);
  card = await expect(/Withdraw all the ETH/, 60_000);
  press(card.id, button(card, /Confirm withdraw/));
  ok(/Sent [\d.]+ ETH/.test((await expect(RESULT, 120_000)).text) && (await ethOf(addr)) < parseEther('0.0001'), '/withdraw all ETH empties the wallet (gas dust only)');

  console.log('deep link, groups');
  say(`/start p_${pool.slice(2).toLowerCase()}`);
  ok(/ETH \/ USDG<\/b> · bin step/.test((await expect(/ETH \/ USDG<\/b> · bin step/, 60_000)).text), 'the deep link /start p_<pair> opens the pool card');
  say('/pools@palantius_bot', GUSER, 'supergroup');
  const gl = await expect(/Palantius pools/, 60_000);
  ok(gl.chat === GROUP && gl.buttons.some((b) => b.data === `p:${pool}`) && !gl.buttons.some((b) => /^(m|sw|ad|rm|cr):/.test(b.data || '')), '/pools@palantius_bot answers in the group with pool buttons only');
  press(gl.id, `p:${pool}`, GUSER);
  const gcard = await expect(/ETH \/ USDG<\/b> · bin step/, 60_000);
  ok(gcard.chat === GROUP && gcard.buttons.every((b) => b.url && !b.data) && gcard.buttons.some((b) => b.url.includes(`?start=p_${pool.slice(2).toLowerCase()}`)), 'a pool card in a group has link buttons only (private chat deep link, pool page)');
  say('/pool@palantius_bot NVDA/USDG', GUSER, 'supergroup');
  ok((await expect(/NVDA \/ USDG<\/b> · bin step/, 60_000)).chat === GROUP, '/pool in a group shows a read-only card');
  say('/help', GUSER, 'supergroup');
  ok(/Swaps, liquidity and wallets work in a private chat/.test((await expect(/private chat with me/)).text), '/help in a group explains what works there');
  say('/swap@palantius_bot 0.1 ETH USDG', GUSER, 'supergroup');
  const gdm = await expect(/private chat/);
  ok(gdm.chat === GROUP && !/Your wallet|0x[0-9a-fA-F]{40}/.test(gdm.text), 'trading in a group points to the private chat, with no wallet');
  say('/wallet@otherbot', GUSER, 'supergroup');
  say('gm everyone', GUSER, 'supergroup');
  say(pool, GUSER, 'supergroup');
  ok(await silence(3000), "another bot's command, plain chat and a pasted address get no answer in a group");
  press(gcard.id, `sw:p:${pool}`, GUSER);
  await sleep(1500);
  ok(answers.includes('Open a private chat with me to trade.'), 'a trade button pressed in a group is refused with a short notice');
  await sleep(800);
  ok(!users()[String(GUSER)], 'group users get no wallet and no record');

  console.log('copy and secrets');
  const texts = log.filter((x) => x.text).map((x) => x.text + ' ' + x.buttons.map((b) => b.text).join(' '));
  const src = ['bot.mjs', 'commands.json', 'chain.mjs', 'wallets.mjs', 'store.mjs', 'tg.mjs'].map((f) => readFileSync(join(BOT, f), 'utf8')).join('\n');
  const all = texts.join('\n') + src;
  ok(!/\p{Extended_Pictographic}/u.test(all), 'no emoji in any message, button, command or source string');
  ok(!/\b(demo|prelim)\b/i.test(all), 'never "demo" or "prelim"');
  const stres = await (await fetch(`http://127.0.0.1:${P.bot}`)).json();
  ok(stres.token && stres.master && stres.live && stres.username === 'palantius_bot' && stres.alertsSent >= 2 && stres.updates > 60, 'status page: token, master, live, username, alerts sent');
  ok(!/0x[0-9a-f]{64}/i.test(JSON.stringify(stres)) && !botOut.includes(MASTER.slice(2)) && !botOut.includes(key.slice(2)) && !botOut.includes(TOKEN) && !readFileSync(join(TMP, 'data/users.json'), 'utf8').includes(key.slice(2)), 'no key or token in the status page, the logs or users.json');

  if (process.env.E2E_LOG) writeFileSync(process.env.E2E_LOG, log.filter((x) => x.text).map((x) => `--- ${x.type} ${x.id} -> ${x.chat}\n${x.text}\n[${(x.buttons || []).map((b) => b.text).join(' | ')}]`).join('\n'));
  if (process.env.E2E_BOTLOG) writeFileSync(process.env.E2E_BOTLOG, botOut);
  console.log(`\nALL ${passed} CHECKS PASSED in ${Math.round((Date.now() - T0) / 1000)} s`);
  process.exitCode = 0;
} catch (err) {
  console.error(`\n${err.message} (after ${Math.round((Date.now() - T0) / 1000)} s)`);
  console.error('--- bot output ---\n' + botOut.slice(-4000));
  if (process.env.E2E_LOG) writeFileSync(process.env.E2E_LOG, log.filter((x) => x.text).map((x) => `--- ${x.type} ${x.id} -> ${x.chat}\n${x.text}\n[${(x.buttons || []).map((b) => b.text).join(' | ')}]`).join('\n'));
  process.exitCode = 1;
} finally {
  cleanup();
  setTimeout(() => process.exit(process.exitCode), 300);
}
