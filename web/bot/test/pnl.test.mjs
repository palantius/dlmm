// PnL cards: the price read from a deposit's own bins, the PnL sum, the HTTP routes and the PNG.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { activeOf, pnlOf, createPnl } from '../pnl.mjs';
import { renderPnl } from '../pnl-card.mjs';
import { priceFromId } from '../../js/dlmm/math.js';

const b = (id, x, y) => ({ id, x: BigInt(x), y: BigInt(y) });
const P = { x: { a: '0x0bd7d308f8e1639fab988df18a8011f41eacad73', s: 'WETH', d: 18 }, y: { a: '0x1111111111111111111111111111111111111111', s: 'USDG', d: 6 }, binStep: 10, activeId: 8388608 + 7000 };

test('activeOf: the bin with both tokens, else the edge between Y below and X above', () => {
  assert.equal(activeOf([b(10, 0, 5), b(11, 3, 4), b(12, 7, 0)]), 11);
  assert.equal(activeOf([b(10, 0, 5), b(11, 0, 5), b(14, 7, 0)]), 13); // (11 + 14) / 2 rounded
  assert.equal(activeOf([b(20, 1, 0), b(21, 1, 0)]), 20);
  assert.equal(activeOf([b(5, 0, 1), b(6, 0, 1)]), 6);
  assert.equal(activeOf([b(5, 0, 0)]), null);
});

test('pnlOf: same amounts at the same price is 0; more value now is a gain', () => {
  const price = priceFromId(P.activeId, P.binStep, 18, 6);
  const dep = [{ block: 1, bins: [b(P.activeId, 10n ** 18n, 0)] }];
  const flat = pnlOf({ p: P, deposits: dep, withdrawals: [], now: { x: 10n ** 18n, y: 0n } });
  assert.ok(Math.abs(flat.pnl) < 1e-9 && Math.abs(flat.pnlPct) < 1e-9);
  assert.ok(Math.abs(flat.in.value - price) < 1e-9);
  // took half out as USDG worth 0.6 of the deposit, still holds half the ETH: +10%
  const half = BigInt(Math.round(price * 0.6 * 1e6));
  const up = pnlOf({ p: P, deposits: dep, withdrawals: [{ block: 2, bins: [b(P.activeId, 0, half)] }], now: { x: 5n * 10n ** 17n, y: 0n } });
  assert.ok(Math.abs(up.pnlPct - 10) < 0.01, `got ${up.pnlPct}`);
  const down = pnlOf({ p: P, deposits: dep, withdrawals: [], now: { x: 9n * 10n ** 17n, y: 0n } });
  assert.ok(down.pnl < 0 && Math.abs(down.pnlPct + 10) < 0.01);
});

test('routes: bad input is refused, unknown cards are 404', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pnl-'));
  const P2 = createPnl({ rpc: async (m) => (m === 'eth_blockNumber' ? '0x10' : []), pub: {}, allPairs: async () => [], pairAt: async () => P, positionIn: async () => ({ p: P, bins: [] }), startBlock: 1, dir, render: () => Buffer.alloc(0), saveCard: () => {}, log: () => {} });
  const srv = http.createServer((req, res) => { if (!P2.handle(req, res)) { res.writeHead(404); res.end(); } });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    let r = await fetch(`${base}/pnl/positions?owner=nope`);
    assert.equal(r.status, 400);
    r = await fetch(`${base}/pnl/card/abcdefghij`);
    assert.equal(r.status, 404);
    r = await fetch(`${base}/pnl/card`, { method: 'POST', body: '{"owner":"0x12"}' });
    assert.equal(r.status, 400);
    r = await fetch(`${base}/pnl/positions?owner=0x61e34a13bbd8cd7309bffbc5217a77a38ffac6c7`);
    const j = await r.json();
    assert.equal(r.status, 200); assert.deepEqual(j.positions, []);
    r = await fetch(`${base}/other`);
    assert.equal(r.status, 404);
  } finally { srv.close(); }
});

test('renderPnl: a 1600x900 PNG, up and down', () => {
  for (const pnl of [0.0341, -2.5]) {
    const png = renderPnl({ id: 'abcdefghij', art: 'colonnade', owner: '0x61e34a13bbd8cd7309bffbc5217a77a38ffac6c7', pair: '0x99ad75d2fdaf8bb2dd032ed15f928c634ddb87a3',
      x: P.x, y: P.y, binStep: 10, activeId: P.activeId, deposits: 1, withdrawals: pnl < 0 ? 1 : 0, open: true, inRange: pnl > 0, lo: 1, hi: 2,
      firstAt: 1765500000, block: 139321709, blockAt: 1765870000, in: { x: '4000000000000000', y: '0', value: 5.86 }, out: { x: '0', y: '1000000', value: 1 },
      now: { x: '4023000000000000', y: '11', value: 5.89 }, pnl, pnlPct: pnl * 17, price: 1465 });
    assert.equal(png.subarray(1, 4).toString(), 'PNG');
    assert.equal(png.readUInt32BE(16), 1600); assert.equal(png.readUInt32BE(20), 900);
    assert.ok(png.length > 200_000);
  }
});
