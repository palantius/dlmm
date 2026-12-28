// fork-wallet.js: LOCAL TESTING ONLY. tools/dev.mjs injects this into pages when started with PAL_FORK_WALLET set,
// so the app can be driven against a local anvil fork of Robinhood Chain. It announces an EIP-6963 wallet whose
// requests go to the dev server's /api/rpc-fork (the fork), sending from the test address, which dev.mjs impersonates
// on the fork and funds with ETH at start. eth_chainId is the fork's own (anvil --chain-id 4663 answers 0x1237).
// Never deployed (tools/ is not served).
(function () {
  var acct = window.__PAL_FORK_WALLET;
  if (!acct) return;
  var id = 0;
  var provider = {
    request: async function (a) {
      var m = a.method, p = a.params || [];
      if (m === 'eth_requestAccounts' || m === 'eth_accounts') return [acct];
      if (m === 'wallet_switchEthereumChain' || m === 'wallet_addEthereumChain') return null;
      if (m === 'eth_sendTransaction') { p = [Object.assign({}, p[0], { from: acct })]; }
      var r = await fetch('/api/rpc-fork', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: m, params: p }) });
      var j = await r.json();
      if (j.error) throw Object.assign(new Error(j.error.message), { code: j.error.code, data: j.error.data });
      return j.result;
    },
    on: function () {},
  };
  var info = { uuid: 'fork-test-wallet', name: 'Fork test wallet', icon: '', rdns: 'local.fork' };
  var announce = function () { window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: Object.freeze({ info: info, provider: provider }) })); };
  window.addEventListener('eip6963:requestProvider', announce);
  announce();
})();
