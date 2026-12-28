// Docs: the fee table from the presets, and the contract addresses once launched.
import './shell.js';
import { $, esc } from './util.js';
import { PRESETS, dep, explorer } from './chain.js';

$('#fee-table tbody').innerHTML = PRESETS.map((p) => `<tr><td>${p.binStep}</td><td>${(p.binStep / 100).toFixed(2)}%</td><td>${p.baseFee.toFixed(p.baseFee < 0.1 ? 3 : 2).replace(/0$/, '')}%</td></tr>`).join('');
(async () => {
  const d = await dep();
  if (!d.launched) return;
  const rows = [['Factory', d.factory], ['Router', d.router], ['Quoter', d.quoter], ['Lens', d.lens], ['Pair implementation', d.pairImplementation], ['WETH', d.wnative]].filter(([, a]) => /^0x[0-9a-fA-F]{40}$/.test(a || ''));
  if (!rows.length) return;
  $('#ct-table tbody').innerHTML = rows.map(([n, a]) => `<tr><td>${esc(n)}</td><td class="m"><a href="${explorer('address', a)}" target="_blank" rel="noopener">${esc(a)}</a></td></tr>`).join('');
  $('#ct-table').hidden = false;
  $('#ct-note').textContent = 'Palantius on Robinhood Chain. Check an address here before you approve anything.';
})();
