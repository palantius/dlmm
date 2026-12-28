// Local dev server: static files with clean URLs + api/*.js as Vercel-style handlers.
//
// Local fork testing (never deployed), all three together:
//   PAL_DEP=data/deployments.rehearsal.json   serve a fork's deployments file as /data/deployments.json, marked
//                                              launched (in memory only: the file on disk keeps launched:false)
//   PAL_FORK_RPC=http://127.0.0.1:8745        send every /api/rpc read and write to that anvil fork
//   PAL_FORK_WALLET=0x...                     inject tools/fork-wallet.js into pages: an EIP-6963 test wallet that
//                                              sends from this address. At start the server impersonates it on the
//                                              fork and tops it up to PAL_FORK_ETH ether (default 2), and to the
//                                              token amounts in PAL_FORK_TOKENS, e.g. "USDG:2000,NVDA:5" (balances
//                                              written straight into the token's storage; the fork only).
// Without PAL_FORK_RPC, /api/rpc is api/rpc.js, which reaches Robinhood Chain over DNS-over-HTTPS here
// (RH_RPC_DOH=1 by default in dev: this machine's DNS hijacks Robinhood hosts; set RH_RPC_DOH=0 to try plain DNS first).
import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { join, extname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const ROOT = resolve(decodeURIComponent(new URL('..', import.meta.url).pathname));
const PORT = +process.env.PORT || 7631;
const FORK = process.env.PAL_FORK_RPC || '';
const WALLET = process.env.PAL_FORK_WALLET || '';
process.env.RH_RPC_DOH ??= '1';
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.png': 'image/png', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.ico': 'image/x-icon', '.jpg': 'image/jpeg', '.txt': 'text/plain', '.xml': 'application/xml', '.webmanifest': 'application/manifest+json', '.mp4': 'video/mp4' };

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  let p = decodeURIComponent(url.pathname);
  try {
    if (p === '/data/deployments.json' && process.env.PAL_DEP) {
      const d = JSON.parse(await readFile(process.env.PAL_DEP, 'utf8'));
      if (FORK) d.launched = true; // a rehearsal on the local fork acts as launched, in this dev server only
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify(d));
    }
    if ((p === '/api/rpc-fork' || p === '/api/rpc') && FORK) {
      const body = await new Promise((ok) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => ok(Buffer.concat(c))); });
      const r = await fetch(FORK, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
      res.setHeader('content-type', 'application/json'); return res.end(await r.text());
    }
    if (p.startsWith('/api/forum/')) { // vercel.json rewrites it to the bot (bot/forum.mjs); here: FORUM_URL, default the live bot
      const body = req.method === 'POST' ? await new Promise((ok) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => ok(Buffer.concat(c))); }) : undefined;
      const h = { 'content-type': 'application/json' };
      if (req.headers['x-forum-key']) h['x-forum-key'] = req.headers['x-forum-key'];
      const r = await fetch((process.env.FORUM_URL || 'https://palantius.app/api') + '/forum/' + req.url.slice(11), { method: req.method, headers: h, body });
      res.statusCode = r.status; res.setHeader('content-type', 'application/json'); return res.end(await r.text());
    }
    if (p.startsWith('/api/market/')) { // vercel.json rewrites it to the bot (bot/market.mjs); here: MARKET_URL, default the live one
      const r = await fetch((process.env.MARKET_URL || 'https://palantius.app/api') + req.url.replace(/^\/api/, '')); res.statusCode = r.status; res.setHeader('content-type', 'application/json'); return res.end(await r.text());
    }
    if (p.startsWith('/api/pnl/') || p.startsWith('/e/')) { // vercel.json rewrites these to the bot (pnl.mjs, share.mjs); here: PNL_URL, default the live bot
      const body = req.method === 'POST' ? await new Promise((ok) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => ok(Buffer.concat(c))); }) : undefined;
      const r = await fetch((process.env.PNL_URL || 'https://palantius.app/api') + req.url.replace(/^\/api/, ''), { method: req.method, headers: { 'content-type': req.headers['content-type'] || 'application/json' }, body });
      res.statusCode = r.status; res.setHeader('content-type', r.headers.get('content-type') || 'application/octet-stream'); return res.end(Buffer.from(await r.arrayBuffer()));
    }
    if (p.startsWith('/api/') && !p.includes('/_')) {
      const mod = await import(pathToFileURL(join(ROOT, p + '.js')).href + '?t=' + Date.now());
      return await mod.default(req, res);
    }
    if (p.includes('..') || p.startsWith('/_') || p.startsWith('/tools') || p.startsWith('/api')) throw 0;
    if (/^\/pool\/0x[0-9a-fA-F]{40}\/?$/.test(p)) p = '/pool.html';
    let f = join(ROOT, p);
    let s = await stat(f).catch(() => null);
    if (s?.isDirectory()) { f = join(f, 'index.html'); s = await stat(f).catch(() => null); }
    if (!s) { f = join(ROOT, p + '.html'); s = await stat(f).catch(() => null); }
    if (!s) { res.statusCode = 404; f = join(ROOT, '404.html'); }
    res.setHeader('content-type', TYPES[extname(f)] || 'application/octet-stream');
    if (extname(f) === '.html' && WALLET) {
      const fw = await readFile(join(ROOT, 'tools/fork-wallet.js'), 'utf8');
      return res.end(String(await readFile(f)).replace('<head>', `<head><script>window.__PAL_FORK_WALLET=${JSON.stringify(WALLET)};${fw}</script>`));
    }
    res.end(await readFile(f));
  } catch (e) { if (e) console.error(e); res.statusCode = 404; res.end('not found'); }
}).listen(PORT, () => {
  console.log('palantius dev on http://localhost:' + PORT);
  if (FORK && WALLET) fundForkWallet().catch((e) => console.error('fork wallet setup failed:', e.message));
});

// ---------------------------------------------------------------- the fork test wallet (anvil only)
async function fork(method, params = []) {
  const r = await fetch(FORK, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
}
const word = (v) => BigInt(v).toString(16).padStart(64, '0');
const hex = (v) => '0x' + BigInt(v).toString(16);
// OpenZeppelin v5's ERC-7201 ERC20 storage, then plain slots 0..30, for the balances mapping
const BALANCE_SLOTS = [0x52c63247e1f47db19d5ce0460030c497f067ca4cebf71ba98eeadabe20bace00n, ...Array.from({ length: 31 }, (_, i) => BigInt(i))];
async function setTokenBalance(token, holder, amount) {
  const probe = 0x5eed5eed5eed5eedn;
  for (const slot of BALANCE_SLOTS) {
    const key = await fork('web3_sha3', ['0x' + word(holder) + word(slot)]);
    const got = await fork('eth_call', [{ to: token, data: '0x70a08231' + word(holder) }, 'latest', { [token]: { stateDiff: { [key]: '0x' + word(probe) } } }]).catch(() => '0x');
    if (got !== '0x' && BigInt(got) === probe) { await fork('anvil_setStorageAt', [token, key, '0x' + word(amount)]); return slot; }
  }
  throw new Error(`no balance slot found for ${token}`);
}
async function fundForkWallet() {
  const { BY_SYM } = await import(pathToFileURL(join(ROOT, 'js/tokens.js')).href);
  await fork('anvil_impersonateAccount', [WALLET]);
  const want = BigInt(Math.round(Number(process.env.PAL_FORK_ETH || 2) * 1e6)) * 10n ** 12n;
  const have = BigInt(await fork('eth_getBalance', [WALLET, 'latest']));
  if (have < want) await fork('anvil_setBalance', [WALLET, hex(want)]);
  const lines = [`fork wallet ${WALLET}: impersonated, ${Number(have < want ? want : have) / 1e18} ETH`];
  for (const part of String(process.env.PAL_FORK_TOKENS || '').split(',').filter(Boolean)) {
    const [s, n] = part.split(':'), t = BY_SYM[s.trim()];
    if (!t || !(Number(n) > 0)) { lines.push(`  skipped ${part}`); continue; }
    const amount = BigInt(Math.round(Number(n) * 1e6)) * 10n ** BigInt(t.d) / 10n ** 6n;
    const slot = await setTokenBalance(t.a, WALLET, amount);
    lines.push(`  ${n} ${t.s} (balances at slot ${slot > 1000n ? 'ERC-7201' : slot})`);
  }
  console.log(lines.join('\n'));
}
