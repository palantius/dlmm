// node --test tools/mcp.test.mjs
// Unit tests for api/mcp.js: the JSON-RPC / Streamable HTTP layer and every tool, against a fake node that answers
// eth_call with ABI-encoded lens, pair, quoter, token and Multicall3 results (no network). The Agentic DLMM tools
// (get_position, plan_position, plan_rebalance) are checked down to the calldata of the unsigned transactions.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
process.env.DEPLOYMENTS_FILE = new URL('./mcp.test.deployments.json', import.meta.url).href;
const { createHandler, handleMessage, negotiate, TOOLS, units, shortUnits, parseUnits, num } = await import('../api/mcp.js');
import { fn, encodeParams, getPriceFromId128, decodeCall, withSlippage } from '../js/dlmm/index.js';

const LENS = '0x0d14d92af71f07879bdb84e24b28e1cdadf5277d'.toLowerCase();
const QUOTER = '0xa32e18c39500180364cfc63a4ec64aec31ba6d37'.toLowerCase();
const ROUTER = '0x029fd0a3b8982365a789629f72315e1adfd1ade6'.toLowerCase();
const MULTICALL = '0xcA11bde05977b3631167028862bE2a173976CA11'.toLowerCase();
const OWNER = '0xb51dbdbed110c347515bd52a5237b385802d2c45';
const PAIR = '0x99ad75d2fdaf8bb2dd032ed15f928c634ddb87a3';
const WETH = '0x0bd7d308f8e1639fab988df18a8011f41eacad73';
const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168';
const ACTIVE = 8368256;
const STEP = 10;

const fees = { baseFactor: 10000, filterPeriod: 30, decayPeriod: 600, reductionFactor: 5000, variableFeeControl: 40000, protocolShare: 500, maxVolatilityAccumulator: 350000, volatilityAccumulator: 0, volatilityReference: 0, idReference: ACTIVE, timeOfLastUpdate: 0, baseFee: 1000000000000000n, variableFee: 0n, totalFee: 1000000000000000n };
const pairAt = (activeId) => ({
  pair: PAIR,
  tokenX: { token: WETH, decimals: 18, symbol: 'WETH' },
  tokenY: { token: USDG, decimals: 6, symbol: 'USDG' },
  binStep: STEP, activeId, activePrice128: getPriceFromId128(activeId, STEP),
  reserveX: 4000000000000000n, reserveY: 2000000n, protocolFeeX: 0n, protocolFeeY: 0n,
  fees, hooks: '0x' + '0'.repeat(40), createdByOwner: true, ignoredForRouting: false,
});
const pairTuple = pairAt(ACTIVE);
const bin = (id, x, y) => ({ id, reserveX: x, reserveY: y, totalSupply: 1n });
// the pool's non-empty bins for the wallet tools: 1000 shares each; OWNER holds half of ACTIVE-2 .. ACTIVE+2
const POOL_BINS = [-2, -1, 0, 1, 2, 40].map((d) => ({ id: ACTIVE + d, reserveX: d >= 0 ? 2000000000000000n : 0n, reserveY: d <= 0 ? 3000000n : 0n, totalSupply: 1000n }));
const HELD = new Map([-2, -1, 0, 1, 2].map((d) => [ACTIVE + d, 500n]));

/** opts: active (the pair's active bin), held (Map id -> OWNER's shares), approved, eth, usdg, allowance (raw) */
function fakeNode(opts = {}) {
  const o = { active: ACTIVE, held: HELD, approved: false, eth: 10n ** 18n, usdg: 50_000_000n, allowance: 0n, ...opts };
  const calls = [];
  const sel = (c, n) => fn(c, n).selector;
  const enc = (c, n, vals) => encodeParams(fn(c, n).outputs, vals);
  const pt = pairAt(o.active);
  const request = async ({ method, params }) => {
    calls.push(method);
    assert.equal(method, 'eth_call', 'the server only makes eth_call reads');
    const { to, data } = params[0];
    const s = data.slice(0, 10);
    const t = to.toLowerCase();
    if (t === LENS && s === sel('PalantiusLens', 'getPairs')) return enc('PalantiusLens', 'getPairs', [[pt], 1n]);
    if (t === LENS && s === sel('PalantiusLens', 'getPair')) {
      if (!data.includes(PAIR.slice(2))) throw Object.assign(new Error('execution reverted'), { rpc: true });
      return enc('PalantiusLens', 'getPair', [pt]);
    }
    if (t === LENS && s === sel('PalantiusLens', 'getNonEmptyBins')) return enc('PalantiusLens', 'getNonEmptyBins', [POOL_BINS]);
    if (t === PAIR && s === sel('LBPair', 'balanceOfBatch')) {
      const [accounts, ids] = decodeCall(fn('LBPair', 'balanceOfBatch'), data);
      assert.ok(accounts.every((a) => a === OWNER));
      return enc('LBPair', 'balanceOfBatch', [ids.map((id) => o.held.get(Number(id)) || 0n)]);
    }
    if (t === PAIR && s === sel('LBPair', 'isApprovedForAll')) {
      assert.deepEqual(decodeCall(fn('LBPair', 'isApprovedForAll'), data), [OWNER, ROUTER]);
      return enc('LBPair', 'isApprovedForAll', [o.approved]);
    }
    if (t === MULTICALL && s === sel('Multicall3', 'getEthBalance')) return enc('Multicall3', 'getEthBalance', [o.eth]);
    if (t === USDG && s === sel('ERC20', 'balanceOf')) return enc('ERC20', 'balanceOf', [o.usdg]);
    if (t === USDG && s === sel('ERC20', 'allowance')) {
      assert.deepEqual(decodeCall(fn('ERC20', 'allowance'), data), [OWNER, ROUTER]);
      return enc('ERC20', 'allowance', [o.allowance]);
    }
    if (t === LENS && s === sel('PalantiusLens', 'getBinsAround')) {
      return enc('PalantiusLens', 'getBinsAround', [ACTIVE, [bin(ACTIVE - 1, 0n, 1000000n), bin(ACTIVE, 1000000000000000n, 1000000n), bin(ACTIVE + 1, 3000000000000000n, 0n)]]);
    }
    if (t === PAIR && s === sel('LBPair', 'getSwapOut')) return enc('LBPair', 'getSwapOut', [0n, 68150951318516n, 101n]);
    if (t === QUOTER && s === sel('LBQuoter', 'findBestPathFromAmountIn')) {
      return enc('LBQuoter', 'findBestPathFromAmountIn', [{ route: [USDG, WETH], pairs: [PAIR], binSteps: [10n], versions: [3], amounts: [100000n, 68150951318516n], virtualAmountsWithoutSlippage: [100000n, 68219170000000n], fees: [1010000000000000n] }]);
    }
    throw new Error(`unexpected call to ${to} ${s}`);
  };
  return { request, calls };
}

async function post(handler, body, { raw = false, method = 'POST', headers = {} } = {}) {
  const req = Readable.from(method === 'POST' ? [Buffer.from(raw ? body : JSON.stringify(body))] : []);
  req.method = method;
  req.headers = headers;
  const out = { status: 0, headers: {}, body: '' };
  const res = { setHeader: (k, v) => { out.headers[k.toLowerCase()] = v; }, end: (s) => { out.body = s || ''; }, set statusCode(v) { out.status = v; } };
  await handler(req, res);
  out.json = out.body ? JSON.parse(out.body) : null;
  return out;
}
const callTool = (name, args) => ({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: args } });
const toolJson = (r) => JSON.parse(r.json.result.content[0].text);

test('initialize echoes a supported protocol version, else 2025-06-18', async () => {
  const h = createHandler(fakeNode());
  for (const [asked, want] of [['2025-06-18', '2025-06-18'], ['2025-03-26', '2025-03-26'], ['2024-11-05', '2024-11-05'], ['2099-01-01', '2025-06-18'], [undefined, '2025-06-18']]) {
    const r = await post(h, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: asked, capabilities: {}, clientInfo: { name: 't', version: '0' } } });
    assert.equal(r.status, 200);
    assert.equal(r.json.id, 1);
    assert.equal(r.json.result.protocolVersion, want);
    assert.equal(r.json.result.serverInfo.name, 'palantius');
    assert.ok(r.json.result.serverInfo.version);
    assert.deepEqual(r.json.result.capabilities, { tools: { listChanged: false } });
  }
  assert.equal(negotiate('2025-11-25'), '2025-11-25');
});

test('notifications and client responses get 202 with no body', async () => {
  const h = createHandler(fakeNode());
  const n = await post(h, { jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(n.status, 202);
  assert.equal(n.body, '');
  const r = await post(h, { jsonrpc: '2.0', id: 3, result: {} });
  assert.equal(r.status, 202);
});

test('ping, unknown method, bad JSON, bad request, batch', async () => {
  const h = createHandler(fakeNode());
  assert.deepEqual((await post(h, { jsonrpc: '2.0', id: 'a', method: 'ping' })).json, { jsonrpc: '2.0', id: 'a', result: {} });
  const u = await post(h, { jsonrpc: '2.0', id: 2, method: 'nope/nothing' });
  assert.equal(u.json.error.code, -32601);
  const p = await post(h, '{"jsonrpc":', { raw: true });
  assert.equal(p.status, 400);
  assert.equal(p.json.error.code, -32700);
  const bad = await post(h, { id: 4, method: 'ping' });
  assert.equal(bad.json.error.code, -32600);
  const b = await post(h, [{ jsonrpc: '2.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', id: 2, method: 'tools/list' }]);
  assert.equal(b.status, 200);
  assert.equal(b.json.length, 2);
  assert.deepEqual(b.json.map((x) => x.id), [1, 2]);
});

test('GET is 405 with a JSON description, OPTIONS is a CORS preflight, CORS is open on every answer', async () => {
  const h = createHandler(fakeNode());
  const g = await post(h, null, { method: 'GET' });
  assert.equal(g.status, 405);
  assert.equal(g.json.name, 'palantius');
  assert.equal(g.json.readOnly, true);
  assert.equal(g.headers['access-control-allow-origin'], '*');
  const o = await post(h, null, { method: 'OPTIONS' });
  assert.equal(o.status, 204);
  assert.match(o.headers['access-control-allow-headers'], /mcp-protocol-version/);
  const p = await post(h, { jsonrpc: '2.0', id: 1, method: 'ping' });
  assert.equal(p.headers['access-control-allow-origin'], '*');
  assert.match(p.headers['content-type'], /application\/json/);
});

test('tools/list: nine read-only tools with object schemas', async () => {
  const h = createHandler(fakeNode());
  const r = await post(h, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const tools = r.json.result.tools;
  assert.deepEqual(tools.map((t) => t.name), ['list_pools', 'get_pool', 'quote_swap', 'get_verification', 'palantius_info', 'get_position', 'plan_position', 'plan_rebalance', 'locksley_check']);
  for (const t of tools) {
    assert.equal(t.inputSchema.type, 'object');
    assert.ok(t.description.length > 40);
    assert.equal(t.annotations.readOnlyHint, true);
    assert.equal(t.annotations.destructiveHint, false);
    assert.equal(t.run, undefined);
  }
  assert.deepEqual(tools.find((t) => t.name === 'quote_swap').inputSchema.required, ['pair', 'amount_in']);
  assert.deepEqual(tools.find((t) => t.name === 'get_position').inputSchema.required, ['pair', 'owner']);
  assert.deepEqual(tools.find((t) => t.name === 'plan_position').inputSchema.required, ['pair', 'owner', 'strategy', 'binsLeft', 'binsRight']);
  assert.deepEqual(tools.find((t) => t.name === 'plan_rebalance').inputSchema.required, ['pair', 'owner', 'rules']);
  for (const name of ['plan_position', 'plan_rebalance']) assert.match(tools.find((t) => t.name === name).description, /Nothing is signed or sent by this server/);
  assert.deepEqual(tools.find((t) => t.name === 'locksley_check').inputSchema.required, ['query']);
  assert.equal(TOOLS.length, 9);
  const init = await post(h, { jsonrpc: '2.0', id: 2, method: 'initialize', params: {} });
  assert.equal(init.json.result.serverInfo.version, '1.1.0');
  assert.match(init.json.result.instructions, /unsigned transactions/);
});

test('list_pools reads the lens and returns numbers as strings', async () => {
  const node = fakeNode();
  const h = createHandler(node);
  const r = await post(h, callTool('list_pools', {}));
  assert.equal(r.json.result.isError, false);
  const d = toolJson(r);
  assert.equal(d.count, '1');
  const p = d.pools[0];
  assert.equal(p.name, 'WETH/USDG');
  assert.equal(p.binStep, '10');
  assert.equal(p.activeId, String(ACTIVE));
  assert.equal(p.reserveX, '0.004');
  assert.equal(p.reserveY, '2');
  assert.equal(p.feeNow, '0.1%');
  assert.ok(Number(p.price) > 1000 && Number(p.price) < 2000);
  assert.equal(typeof p.price, 'string');
  // memoised: a second call within the TTL makes no new node call
  const n = node.calls.length;
  await post(h, callTool('list_pools', {}));
  assert.equal(node.calls.length, n);
});

test('get_pool by name and by address: fees, bins around, links', async () => {
  const h = createHandler(fakeNode());
  for (const pair of ['ETH/USDG', 'usdg/weth@10', PAIR]) {
    const d = toolJson(await post(h, callTool('get_pool', { pair })));
    assert.equal(d.pair, PAIR);
    assert.equal(d.fees.base, '0.1%');
    assert.equal(d.fees.variableNow, '0%');
    assert.equal(d.fees.protocolShareOfFee, '5%');
    assert.equal(d.binsAround.nonEmpty, '3');
    assert.deepEqual(d.binsAround.bins.map((b) => b.offset), ['-1', '0', '1']);
    assert.equal(d.explorer, `https://robinhoodchain.blockscout.com/address/${PAIR}`);
  }
  const miss = await post(h, callTool('get_pool', { pair: 'DOGE/USDG' }));
  assert.equal(miss.json.result.isError, true);
  assert.match(miss.json.result.content[0].text, /no Palantius pool matches/);
  const notPair = await post(h, callTool('get_pool', { pair: '0x' + '1'.repeat(40) }));
  assert.equal(notPair.json.result.isError, true);
  assert.match(notPair.json.result.content[0].text, /not a Palantius pair/);
});

test('quote_swap: pair getSwapOut + quoter route, read-only note, impact and bins crossed', async () => {
  const h = createHandler(fakeNode());
  const d = toolJson(await post(h, callTool('quote_swap', { pair: 'ETH/USDG', amount_in: '0.1', token_in: 'USDG' })));
  assert.match(d.readOnly, /Nothing is signed or sent by this server; the transactions returned are unsigned/);
  assert.equal(d.direction, 'USDG -> WETH');
  assert.equal(d.swapForY, false);
  assert.equal(d.amountIn, '0.1');
  assert.equal(d.amountOutRaw, '68150951318516');
  assert.equal(d.fee, '0.000101 USDG');
  assert.equal(d.binsCrossed, '1');
  assert.ok(d.priceImpact.endsWith('%'));
  assert.equal(d.quoter.samePairAsAsked, true);
  assert.equal(d.quoter.bestBinStep, '10');
  assert.ok(d.quoter.priceImpact.endsWith('%'));
  // swap_for_y works without token_in
  const e = toolJson(await post(h, callTool('quote_swap', { pair: PAIR, amount_in: '0.1', swap_for_y: false })));
  assert.equal(e.direction, 'USDG -> WETH');
  // bad inputs come back as tool errors, not protocol errors
  for (const args of [{ pair: PAIR, amount_in: 'abc', token_in: 'USDG' }, { pair: PAIR, amount_in: '0', token_in: 'USDG' }, { pair: PAIR, amount_in: '1', token_in: 'TSLA' }, { pair: PAIR, amount_in: '1' }]) {
    const r = await post(h, callTool('quote_swap', args));
    assert.equal(r.json.result.isError, true, JSON.stringify(args));
  }
});

test('get_verification and palantius_info need no chain reads', async () => {
  const node = fakeNode();
  const h = createHandler(node);
  const v = toolJson(await post(h, callTool('get_verification', {})));
  assert.equal(v.vectors.count, '8454');
  assert.equal(v.properties.length, 15);
  assert.deepEqual(v.properties.map((p) => p.id), Array.from({ length: 15 }, (_, i) => `P${i + 1}`));
  assert.match(v.scope, /not prove the deployed contracts/);
  assert.equal(v.harmonicMath, 'Aristotle integration with HarmonicMath: ongoing');
  const i = toolJson(await post(h, callTool('palantius_info', {})));
  assert.equal(i.chain.chainId, '4663');
  assert.equal(i.contracts.LBFactory, '0x0060a3472fb6fa24df0fd542c55e1713db1ab333');
  assert.equal(i.token, undefined);
  assert.equal(i.links.agentic, 'https://palantius.app/agentic');
  assert.match(i.mcp.access, /nothing is signed or sent by this server/);
  assert.deepEqual(i.mcp.agentic.tools, ['get_position', 'plan_position', 'plan_rebalance']);
  assert.equal(node.calls.length, 0);
});

test('unknown tool is a JSON-RPC invalid params error; chain failures are tool errors', async () => {
  const h = createHandler(fakeNode());
  const u = await post(h, callTool('send_tokens', {}));
  assert.equal(u.json.error.code, -32602);
  const down = createHandler({ request: async () => { throw new Error('the node answered HTTP 503'); } });
  const r = await post(down, callTool('list_pools', {}));
  assert.equal(r.json.result.isError, true);
  assert.match(r.json.result.content[0].text, /Could not read Robinhood Chain/);
});

test('number helpers', () => {
  assert.equal(units(1234500000000000000n, 18), '1.2345');
  assert.equal(units(0n, 6), '0');
  assert.equal(shortUnits(68150951318516n, 18), '0.0000681509');
  assert.equal(shortUnits(123456789123n, 6), '123456.789123');
  assert.equal(parseUnits('0.001', 18), 1000000000000000n);
  assert.equal(parseUnits(0.5, 6), 500000n);
  assert.equal(parseUnits('1.1234567', 6), 1123456n);
  assert.throws(() => parseUnits('-1', 6));
  assert.equal(num(1464.384612345), '1464.3846');
  assert.equal(num(0.000000011524879123), '0.000000011524879');
});

test('handleMessage never answers a notification', async () => {
  assert.equal(await handleMessage({ jsonrpc: '2.0', method: 'notifications/cancelled', params: {} }, { request: null, cache: new Map() }), null);
});

// ---------------------------------------------------------------------------------------------------------------
// Agentic DLMM: get_position, plan_position, plan_rebalance
// ---------------------------------------------------------------------------------------------------------------
const NOW = 1_800_000_000;
const OPEN = { openAt: '2026-01-01T00:00:00Z', testerHours: 6, seats: 50 }; // past the tester hours: open to everyone
const withNow = (node) => createHandler({ ...node, now: () => NOW, agentic: OPEN });
const RULES = { defaults: { strategy: 'spot', binsLeft: 2, binsRight: 2 }, pools: [{ pair: PAIR, maxAmountX: '5000000000000000', maxAmountY: '10000000' }] };
const sels = (txs) => txs.map((t) => t.data.slice(0, 10));

test('get_position: every bin the wallet holds, totals, range, in range or not', async () => {
  const h = createHandler(fakeNode());
  const d = toolJson(await post(h, callTool('get_position', { pair: 'ETH/USDG', owner: OWNER })));
  assert.match(d.readOnly, /Nothing is signed or sent by this server/);
  assert.equal(d.owner, OWNER);
  assert.equal(d.hasPosition, true);
  assert.equal(d.inRange, true);
  assert.equal(d.outside, null);
  assert.deepEqual([d.range.lo, d.range.hi, d.range.binsHeld], [String(ACTIVE - 2), String(ACTIVE + 2), '5']);
  assert.equal(d.bins.length, 5, 'the non-empty bin at +40 is not held');
  // half the shares of each bin: 0.001 WETH in each of the three at and above, 1.5 USDG in each of the three at and below
  assert.equal(d.totals.x, '0.003');
  assert.equal(d.totals.y, '4.5');
  assert.equal(d.bins[0].shareOfBin, '50%');
  assert.equal(d.bins[0].offset, '-2');
  const far = toolJson(await post(createHandler(fakeNode({ active: ACTIVE + 10 })), callTool('get_position', { pair: PAIR, owner: OWNER })));
  assert.equal(far.inRange, false);
  assert.equal(far.outside.side, 'above');
  assert.equal(far.outside.distance, '8');
  const none = toolJson(await post(createHandler(fakeNode({ held: new Map() })), callTool('get_position', { pair: PAIR, owner: OWNER })));
  assert.equal(none.hasPosition, false);
  assert.equal(none.inRange, null, 'no position: neither in nor out of range');
  assert.deepEqual(none.bins, []);
  for (const owner of ['0x123', '0x' + '0'.repeat(40), undefined]) {
    const bad = await post(h, callTool('get_position', { pair: PAIR, owner }));
    assert.equal(bad.json.result.isError, true);
    assert.match(bad.json.result.content[0].text, /owner must be a wallet address/);
  }
});

test('plan_position: preview plus unsigned approve and addLiquidityNATIVE, as the app builds them', async () => {
  const d = toolJson(await post(withNow(fakeNode()), callTool('plan_position', { pair: 'ETH/USDG', owner: OWNER, strategy: 'curve', binsLeft: 3, binsRight: 3, amountX: '0.01', amountY: '20' })));
  assert.match(d.readOnly, /the transactions returned are unsigned/);
  assert.equal(d.plannedAt, String(NOW));
  assert.equal(d.add.strategy, 'curve');
  assert.equal(d.add.binCount, '7');
  assert.deepEqual([d.add.minId, d.add.maxId, d.add.activeId], [String(ACTIVE - 3), String(ACTIVE + 3), String(ACTIVE)]);
  assert.equal(d.add.amountXRaw, '10000000000000000');
  assert.equal(d.add.bins.length, 7);
  assert.equal(d.warnings, undefined);
  assert.match(d.sendInOrder, /^Unsigned/);
  const [approve, add] = d.transactions;
  assert.equal(d.transactions.length, 2);
  assert.equal(approve.to, USDG);
  assert.deepEqual(decodeCall(fn('ERC20', 'approve'), approve.data), [ROUTER, 20_000_000n]);
  assert.equal(add.to, ROUTER);
  assert.equal(add.value, '10000000000000000', 'ETH goes as value');
  assert.equal(add.chainId, 4663);
  const params = decodeCall(fn('LBRouter', 'addLiquidityNATIVE'), add.data)[0];
  assert.equal(params.deadline, BigInt(NOW + 1200));
  assert.equal(params.amountXMin, withSlippage(10n ** 16n, 50));
  assert.equal(params.amountYMin, withSlippage(20_000_000n, 50));
  assert.equal(params.activeIdDesired, BigInt(ACTIVE));
  assert.equal(params.idSlippage, 5n);
  assert.equal(params.to, OWNER);
  // the allowance already covers it: no approval; a short balance is a warning, not an error
  const e = toolJson(await post(withNow(fakeNode({ allowance: 10n ** 12n, usdg: 1_000_000n })), callTool('plan_position', { pair: PAIR, owner: OWNER, strategy: 'spot', binsLeft: '4', binsRight: 0, amountY: '20' })));
  assert.equal(e.transactions.length, 1);
  assert.equal(e.transactions[0].value, '0');
  assert.ok(e.warnings.some((w) => /can spend 1 USDG, less than amountY/.test(w)));
  assert.ok(e.warnings.some((w) => /one-sided/.test(w)));
  for (const args of [
    { pair: PAIR, owner: OWNER, strategy: 'wide', binsLeft: 1, binsRight: 1, amountX: '1' },
    { pair: PAIR, owner: OWNER, strategy: 'spot', binsLeft: 101, binsRight: 1, amountX: '1' },
    { pair: PAIR, owner: OWNER, strategy: 'spot', binsLeft: 1, binsRight: 1 },
    { pair: PAIR, owner: OWNER, strategy: 'spot', binsLeft: 1, binsRight: 1, amountX: 'abc' },
  ]) {
    const r = await post(withNow(fakeNode()), callTool('plan_position', args));
    assert.equal(r.json.result.isError, true, JSON.stringify(args));
  }
});

test('plan_rebalance: hold in range, replace out of range, place with no position, always inside the rules', async () => {
  const call = (node, extra = {}) => post(withNow(node), callTool('plan_rebalance', { pair: PAIR, owner: OWNER, rules: RULES, ...extra })).then(toolJson);
  const inr = await call(fakeNode());
  assert.equal(inr.decision, 'hold');
  assert.match(inr.reason, /^in range/);
  assert.deepEqual(inr.transactions, []);
  assert.equal(inr.rule.strategy, 'spot');
  assert.equal(inr.rule.minIntervalSec, '3600');

  // out of range by 8 bins: approve USDG for the add, approveForAll, remove the 5 bins, add back what comes out
  const out = await call(fakeNode({ active: ACTIVE + 10 }), { lastActionAt: NOW - 7200 });
  assert.equal(out.decision, 'replace');
  assert.equal(out.position.outside.side, 'above');
  assert.deepEqual(out.remove.ids, [-2, -1, 0, 1, 2].map((d) => String(ACTIVE + d)));
  assert.deepEqual([out.remove.expectedX, out.remove.expectedY], ['0.003', '4.5']);
  assert.deepEqual([out.add.amountXRaw, out.add.amountYRaw, out.add.activeId], ['3000000000000000', '4500000', String(ACTIVE + 10)]);
  assert.deepEqual(sels(out.transactions), [fn('ERC20', 'approve').selector, fn('LBPair', 'approveForAll').selector, fn('LBRouter', 'removeLiquidityNATIVE').selector, fn('LBRouter', 'addLiquidityNATIVE').selector]);
  assert.deepEqual(out.transactions.map((t) => t.to), [USDG, PAIR, ROUTER, ROUTER]);
  const rm = decodeCall(fn('LBRouter', 'removeLiquidityNATIVE'), out.transactions[2].data);
  assert.deepEqual(rm, [USDG, 10, withSlippage(4_500_000n, 50), withSlippage(3n * 10n ** 15n, 50), [-2, -1, 0, 1, 2].map((d) => BigInt(ACTIVE + d)), Array(5).fill(500n), OWNER, BigInt(NOW + 1200)]);
  const add = decodeCall(fn('LBRouter', 'addLiquidityNATIVE'), out.transactions[3].data)[0];
  assert.equal(out.transactions[3].value, '3000000000000000');
  assert.deepEqual(add.deltaIds, [-2n, -1n, 0n, 1n, 2n]);
  assert.equal(add.activeIdDesired, BigInt(ACTIVE + 10));
  // the router is already approved: no approveForAll
  const approved = await call(fakeNode({ active: ACTIVE + 10, approved: true }));
  assert.deepEqual(approved.transactions.map((t) => t.to), [USDG, ROUTER, ROUTER]);
  // the interval has not passed
  const wait = await call(fakeNode({ active: ACTIVE + 10 }), { lastActionAt: NOW - 100 });
  assert.equal(wait.decision, 'hold');
  assert.equal(wait.nextActionAt, String(NOW + 3500));
  // no position: place the budget, capped by what the wallet holds
  const place = await call(fakeNode({ held: new Map(), usdg: 1_000_000n }));
  assert.equal(place.decision, 'place');
  assert.deepEqual([place.add.amountXRaw, place.add.amountYRaw], ['5000000000000000', '1000000']);
  assert.deepEqual(place.transactions.map((t) => t.to), [USDG, ROUTER]);
  assert.equal(place.transactions[1].value, '5000000000000000');
  // outside the allowlist: hold, nothing read for it
  const other = await call(fakeNode(), { rules: { ...RULES, pools: [{ pair: '0x' + '2'.repeat(40), maxAmountY: '1' }] } });
  assert.equal(other.decision, 'hold');
  assert.match(other.reason, /not in rules.pools/);
  // rules that do not validate are a tool error that names the problem
  const bad = await post(withNow(fakeNode()), callTool('plan_rebalance', { pair: PAIR, owner: OWNER, rules: { pools: [{ pair: PAIR, strategy: 'spot', binsLeft: 500, binsRight: 1 }] } }));
  assert.equal(bad.json.result.isError, true);
  assert.match(bad.json.result.content[0].text, /binsLeft must be a whole number of bins from 0 to 100.*set a budget/);
});

test('the read-only guard holds for an injected node too: only eth_call and eth_blockNumber leave the server', async () => {
  const seen = [];
  const h = createHandler({ request: async (m) => { seen.push(m.method); throw new Error('the node answered HTTP 503'); } });
  await post(h, callTool('plan_rebalance', { pair: PAIR, owner: OWNER, rules: RULES }));
  assert.ok(seen.every((m) => m === 'eth_call'));
});

test('locksley_check: official Stock Token with quote and news, price-move stories left out', async () => {
  const calls = [];
  const answers = {
    check_stock_token: { query: 'TSLA', official_contract_for_ticker: '0x322f0929c4625ed5bad873c95208d54e1c003b2d', ticker: 'TSLA', name: 'Tesla', issuer: 'Robinhood Assets (Jersey) Limited' },
    get_stock_quote: { ticker: 'TSLA', token_price_usd: 362.23, reference_last_close_usd: 364.72, reference: 'Chainlink market-hours feed', reference_updated: '2026-12-16T15:04:21.000Z', minting_open: true, multiplier: 1 },
    get_stock_news: { items: [
      { type: 'other', headline: 'A filing', url: 'https://example.com/a', days_ago: 1 },
      { type: 'price_move', headline: 'Shares jump', url: 'https://example.com/b', days_ago: 2 },
      { type: 'earnings', headline: 'Bad link', url: 'javascript:alert(1)', days_ago: 3 },
    ] },
  };
  const locksleyFetch = async (url, init) => {
    const name = url.split('/').pop();
    calls.push([name, JSON.parse(init.body)]);
    return { ok: true, json: async () => ({ tool: name, result: answers[name] }) };
  };
  const h = createHandler({ ...fakeNode(), locksleyFetch });
  const r = toolJson(await post(h, callTool('locksley_check', { query: ' TSLA ' })));
  assert.equal(r.official, true);
  assert.equal(r.contract, '0x322f0929c4625ed5bad873c95208d54e1c003b2d');
  assert.equal(r.quote.referenceLastCloseUsd, '364.72');
  assert.equal(r.quote.mintingOpen, true);
  assert.deepEqual(r.news.map((n) => n.headline), ['A filing']);
  assert.deepEqual(calls.map((c) => c[0]).sort(), ['check_stock_token', 'get_stock_news', 'get_stock_quote']);
  assert.deepEqual(calls.find((c) => c[0] === 'check_stock_token')[1], { query: 'TSLA' });

  const down = createHandler({ ...fakeNode(), locksleyFetch: async () => ({ ok: false, status: 503 }) });
  const e = await post(down, callTool('locksley_check', { query: 'TSLA' }));
  assert.equal(e.json.result.isError, true);
  assert.match(e.json.result.content[0].text, /Locksley tools did not answer/);
  const empty = await post(h, callTool('locksley_check', { query: '' }));
  assert.equal(empty.json.result.isError, true);
});
