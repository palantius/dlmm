// chain.js: the app pages' link to Palantius's contracts on Robinhood Chain. Reads go through the site's read-only RPC
// (/api/rpc), writes through the connected wallet (wallet.sendTx, which simulates first). Contract addresses come
// from /data/deployments.json (written at launch); until then `live()` is false and pages say so.
import { rpc, sendTx, state } from './wallet.js';
import { readContract, encodeCall, decodeResult, fn, feeToPercent, price128ToPrice } from './dlmm/index.js';
import { deployments, CHAIN } from './config.js';
import { BY_ADDR, BY_SYM, ETH } from './tokens.js';
import { esc } from './util.js';

export const request = ({ method, params }) => rpc(method, params);
export const read = (address, contract, name, args = []) => readContract(request, { address, contract, name, args });

const ADDR = /^0x[0-9a-fA-F]{40}$/;
// the router's wrapped native coin: WETH. The deployment's own wnative wins once it is read (dep() below).
export let WNATIVE = BY_SYM.WETH.a.toLowerCase();

let D = null;
/** The deployment: { launched, factory, router, quoter, lens, wnative, ... } */
export async function dep() {
  if (!D) { D = await deployments(); if (ADDR.test(D.wnative || '')) WNATIVE = D.wnative.toLowerCase(); }
  return D;
}
export async function live() { const d = await dep(); return !!(d.launched && ADDR.test(d.lens || '')); }

// the quote assets a pool can be priced in (LBFactory.isQuoteAsset), in the order the app offers them
export const QUOTES = ['USDG', 'WETH'];

// the bin-step ladder (contracts/script/PalantiusPresets.sol): base fee % = baseFactor * binStep / 1e6
export const PRESETS = [[1, 20000], [2, 15000], [5, 8000], [10, 10000], [15, 10000], [20, 10000], [25, 10000], [50, 8000], [80, 8000], [100, 8000], [125, 9125], [200, 12500]]
  .map(([binStep, baseFactor]) => ({ binStep, baseFee: (baseFactor * binStep) / 1e6 }));
export const presetFee = (bs) => PRESETS.find((p) => p.binStep === Number(bs))?.baseFee ?? null;

// ---------------------------------------------------------------- tokens
const meta = new Map();
/** A token by address: from js/tokens.js when listed (with its logo), else read from the chain. */
export async function token(addr) {
  const a = String(addr).toLowerCase();
  if (BY_ADDR[a]) return BY_ADDR[a];
  if (meta.has(a)) return meta.get(a);
  const p = (async () => {
    const [d, s] = await Promise.all([read(a, 'ERC20', 'decimals'), read(a, 'ERC20', 'symbol').catch(() => 'TOKEN')]);
    return { a, s: String(s).slice(0, 16), n: String(s).slice(0, 32), d: Number(d), k: 'token', logo: '' };
  })();
  meta.set(a, p);
  return p;
}
/** A listed token, or the lens's { token, decimals, symbol } with no logo of its own. */
export const tokFromLens = (t) => BY_ADDR[t.token.toLowerCase()] || { a: t.token, s: t.symbol, n: t.symbol, d: t.decimals, k: 'token', logo: '' };
/** The token's display symbol in the app: WETH reads as ETH (the app wraps and unwraps it). */
export const isNative = (t) => !!t?.a && t.a.toLowerCase() === WNATIVE;
export const sym = (t) => (isNative(t) ? ETH.s : t?.s || '?');
export const nameOf = (t) => (isNative(t) ? 'Ether' : t?.n || t?.s || '');
export const logoOf = (t) => (isNative(t) ? ETH.logo : t.logo);

// ---------------------------------------------------------------- amounts
/** Raw units to a short decimal string: up to `dp` decimals, thousands separated. */
export function fmt(raw, decimals, dp = 4) {
  const v = BigInt(raw ?? 0), neg = v < 0n, a = neg ? -v : v, base = 10n ** BigInt(decimals);
  const whole = a / base, frac = a % base;
  let f = frac.toString().padStart(decimals, '0').slice(0, Math.max(0, dp)).replace(/0+$/, '');
  if (whole === 0n && !f && a > 0n) return (neg ? '-' : '') + '<0.' + '0'.repeat(Math.max(0, dp - 1)) + '1';
  return (neg ? '-' : '') + whole.toLocaleString('en-US') + (f ? '.' + f : '');
}
/** A typed amount to raw units; null when it is not a number or has more decimals than the token. */
export function parse(str, decimals) {
  const s = String(str ?? '').trim().replace(/,/g, '');
  if (!/^\d*\.?\d*$/.test(s) || s === '' || s === '.') return null;
  const [w, f = ''] = s.split('.');
  if (f.length > decimals) return null;
  return BigInt(w || '0') * 10n ** BigInt(decimals) + BigInt((f + '0'.repeat(decimals)).slice(0, decimals) || '0');
}
export const toNum = (raw, decimals) => Number(BigInt(raw ?? 0)) / 10 ** decimals;
export function fmtPrice(p) {
  if (!Number.isFinite(p) || p <= 0) return '-';
  if (p >= 1e6) return p.toLocaleString('en-US', { maximumFractionDigits: 0 });
  if (p >= 1) return p.toLocaleString('en-US', { maximumFractionDigits: p >= 1000 ? 2 : 4 });
  return p.toPrecision(4);
}
export const pct = (fee) => `${feeToPercent(fee).toFixed(feeToPercent(fee) < 0.1 ? 3 : 2).replace(/0$/, '')}%`;

// ---------------------------------------------------------------- pairs
/** Every pair, newest last (the lens pages by 100). */
export async function pairs() {
  const d = await dep();
  const out = [];
  for (let start = 0; ; start += 100) {
    const r = await read(d.lens, 'PalantiusLens', 'getPairs', [start, 100]);
    out.push(...r.pairs);
    if (out.length >= Number(r.total) || !r.pairs.length) break;
  }
  return out;
}
export const pair = async (addr) => read((await dep()).lens, 'PalantiusLens', 'getPair', [addr]);
/** A lens Pair as the app shows it: tokens with logos, the price (Y per X), liquidity valued in Y. */
export function view(p) {
  const x = tokFromLens(p.tokenX), y = tokFromLens(p.tokenY);
  const price = price128ToPrice(p.activePrice128, p.tokenX.decimals, p.tokenY.decimals);
  const tvlY = toNum(p.reserveX, p.tokenX.decimals) * price + toNum(p.reserveY, p.tokenY.decimals);
  return { ...p, x, y, price, tvlY };
}

// ---------------------------------------------------------------- the wallet's side
export const me = () => state().account;
export async function balance(t, owner = me()) {
  if (!owner) return 0n;
  if (isNative(t)) return BigInt(await rpc('eth_getBalance', [owner, 'latest']));
  return read(t.a, 'ERC20', 'balanceOf', [owner]);
}
/** Approves `spender` for exactly `amount` of token `t` when the allowance is short (a wallet step). */
export async function approve(t, spender, amount, onStep) {
  const owner = me();
  const have = await read(t.a, 'ERC20', 'allowance', [owner, spender]);
  if (have >= BigInt(amount)) return null;
  onStep && onStep(`Approve ${sym(t)}`);
  const r = await sendTx({ to: t.a, data: encodeCall(fn('ERC20', 'approve'), [spender, amount]) });
  if (!r.ok) throw new Error(`the ${sym(t)} approval failed`);
  return r;
}
export async function send(to, contract, name, args, value = 0n, onStep) {
  return sendTx({ to, data: encodeCall(fn(contract, name), args), value }, onStep);
}
export const deadline = (min = 20) => Math.floor(Date.now() / 1000) + min * 60;

/** A readable reason from a failed call or transaction. */
export function why(e) {
  if (e?.code === 4001 || /user rejected|denied/i.test(e?.message || '')) return 'Cancelled in your wallet';
  if (e?.code === 'NO_WALLET') return 'Connect a wallet first';
  const m = String(e?.message || e || 'Something went wrong');
  const lb = /LB\w+__(\w+)/.exec(m + ' ' + JSON.stringify(e?.data || ''));
  if (lb) return 'The pool refused it: ' + lb[1].replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
  if (/insufficient funds/i.test(m)) return 'Not enough ETH for this and its gas';
  return m.length > 140 ? m.slice(0, 140) + '...' : m;
}

/** A Blockscout link: kind 'tx' (a hash) or 'address'. */
export const explorer = (kind, a) => `${CHAIN.explorer}/${kind === 'tx' ? 'tx' : 'address'}/${a}`;
export const tokLabel = (t) => `<span class="tk-l" style="--s:22px"><img src="${esc(logoOf(t) || '/brand/sun-96.webp')}" alt="" width="22" height="22"></span>${esc(sym(t))}`;
