// Wallet connection (EIP-6963, with window.ethereum as a fallback), Robinhood Chain switching, reads through the site's
// read-only RPC, and sending a transaction from the connected wallet.
import { CHAIN } from './config.js';

const CHAIN_HEX = '0x' + CHAIN.id.toString(16);
const found = new Map(); // uuid -> { info, provider }
let current = null; // { info, provider }
let account = null;
const listeners = new Set();

export const onChange = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
const emit = () => listeners.forEach((fn) => { try { fn(state()); } catch {} });
export const state = () => ({ account, wallet: current?.info?.name || null, wallets: [...found.values()].map((w) => w.info) });

addEventListener('eip6963:announceProvider', (e) => {
  const { info, provider } = e.detail || {};
  if (!info?.uuid || !provider) return;
  found.set(info.uuid, { info, provider });
  emit();
});
dispatchEvent(new Event('eip6963:requestProvider'));

function fallback() {
  if (found.size || !window.ethereum) return;
  found.set('injected', { info: { uuid: 'injected', name: window.ethereum.isMetaMask ? 'MetaMask' : 'Browser wallet', icon: '', rdns: 'injected' }, provider: window.ethereum });
}

export async function connect(uuid) {
  fallback();
  const w = uuid ? found.get(uuid) : found.size === 1 ? [...found.values()][0] : null;
  if (!w) throw new Error(found.size ? 'pick a wallet' : 'No wallet found. Install a browser wallet such as MetaMask or Rabby.');
  const accts = await w.provider.request({ method: 'eth_requestAccounts' });
  current = w;
  account = accts?.[0] || null;
  localStorage.setItem('pal.wallet', w.info.rdns || w.info.uuid);
  w.provider.on?.('accountsChanged', (a) => { account = a?.[0] || null; emit(); });
  w.provider.on?.('chainChanged', () => emit());
  emit();
  return account;
}

// reconnect silently to the wallet used last time, if it still authorizes this site
export async function restore() {
  await new Promise((r) => setTimeout(r, 250));
  fallback();
  const last = localStorage.getItem('pal.wallet');
  if (!last) return null;
  const w = [...found.values()].find((x) => x.info.rdns === last || x.info.uuid === last);
  if (!w) return null;
  try {
    const accts = await w.provider.request({ method: 'eth_accounts' });
    if (accts?.[0]) { current = w; account = accts[0]; w.provider.on?.('accountsChanged', (a) => { account = a?.[0] || null; emit(); }); w.provider.on?.('chainChanged', () => emit()); emit(); }
  } catch {}
  return account;
}

// personal_sign: one free signature . It sends no transaction.
export async function signMessage(message) {
  if (!current || !account) throw new Error('Connect a wallet first.');
  const hex = '0x' + [...new TextEncoder().encode(message)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return current.provider.request({ method: 'personal_sign', params: [hex, account] });
}

export function disconnect() {
  current = null; account = null;
  localStorage.removeItem('pal.wallet');
  emit();
}

// the chain the connected wallet is on ('0x1237' is Robinhood Chain, 4663), or null without a wallet
export async function chainId() {
  const p = current?.provider;
  if (!p) return null;
  try { return String(await p.request({ method: 'eth_chainId' })).toLowerCase(); } catch { return null; }
}
export const CHAIN_ID_HEX = CHAIN_HEX;

export async function ensureChain() {
  const p = current?.provider;
  if (!p) throw new Error('connect a wallet first');
  const id = await p.request({ method: 'eth_chainId' });
  if (String(id).toLowerCase() === CHAIN_HEX) return;
  try {
    await p.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: CHAIN_HEX }] });
  } catch (e) {
    if (e?.code !== 4902 && !/unrecognized|not added|unknown chain/i.test(e?.message || '')) throw e;
    await p.request({ method: 'wallet_addEthereumChain', params: [{ chainId: CHAIN_HEX, chainName: CHAIN.name, nativeCurrency: { name: 'Ether', symbol: CHAIN.native, decimals: 18 }, rpcUrls: [CHAIN.publicRpc], blockExplorerUrls: [CHAIN.explorer] }] });
  }
}

// ---------------------------------------------------------------- reads through the site's read-only RPC
let rid = 0;
export async function rpc(method, params) {
  const r = await fetch(CHAIN.rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rid, method, params }) });
  const j = await r.json();
  if (j.error) throw Object.assign(new Error(j.error.message || 'rpc error'), { code: j.error.code, data: j.error.data });
  return j.result;
}
export const call = (to, data) => rpc('eth_call', [{ to, data }, 'latest']);
// up to five calls in one request (the read-only proxy's batch cap): [[method, params], ...] -> results, an Error
// object in place of each call that failed
export async function rpcBatch(calls) {
  const body = calls.map(([method, params], i) => ({ jsonrpc: '2.0', id: i + 1, method, params }));
  const r = await fetch(CHAIN.rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json();
  if (!Array.isArray(j)) throw new Error(j?.error?.message || 'rpc error');
  const byId = new Map(j.map((x) => [x.id, x]));
  return body.map((b) => {
    const x = byId.get(b.id);
    if (!x || x.error) return Object.assign(new Error(x?.error?.message || 'rpc error'), { code: x?.error?.code, data: x?.error?.data });
    return x.result;
  });
}


export async function waitReceipt(hash, timeoutMs = 120000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const r = await rpc('eth_getTransactionReceipt', [hash]).catch(() => null);
    if (r) return r;
    await new Promise((res) => setTimeout(res, 1500));
  }
  throw new Error('the transaction is taking a while; check it on the explorer');
}


// Any transaction from the connected wallet on Robinhood Chain: switch chain, simulate (eth_estimateGas through the
// site's read-only RPC, so a revert is caught before the wallet opens), sign, wait for the receipt.
//   onStep('chain' | 'check' | 'sign' | 'mining', hash?)  -> { hash, receipt, ok }
// A failed simulation throws with the node's revert data on err.data; a wallet refusal keeps the wallet's code (4001).
export async function sendTx({ to, data, value = 0n }, onStep = () => {}) {
  if (!current || !account) throw Object.assign(new Error('connect a wallet first'), { code: 'NO_WALLET' });
  onStep('chain');
  await ensureChain();
  const tx = { from: account, to, data, value: '0x' + BigInt(value).toString(16) };
  onStep('check');
  const gas = await rpc('eth_estimateGas', [tx]);
  tx.gas = '0x' + ((BigInt(gas) * 13n) / 10n).toString(16);
  onStep('sign');
  const hash = await current.provider.request({ method: 'eth_sendTransaction', params: [tx] });
  onStep('mining', hash);
  const receipt = await waitReceipt(hash);
  return { hash, receipt, ok: receipt.status === '0x1' };
}
