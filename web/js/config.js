// Site-wide settings. Addresses here are public; keys never live in this repo.
export const SITE = {
  name: 'Palantius',
  url: 'https://palantius.app',
  // links that do not exist yet stay empty, and the pages then leave their buttons out
  x: 'https://x.com/PalantiusApp',
  github: 'https://github.com/palantius',
  telegram: 'https://t.me/palantius_bot', // the bot in bot/
  copyright: '© 2026 Palantius',
};

export const CHAIN = {
  id: 4663,
  name: 'Robinhood Chain',
  native: 'ETH',
  rpc: '/api/rpc',
  explorer: 'https://robinhoodchain.blockscout.com',
  publicRpc: 'https://rpc.mainnet.chain.robinhood.com',
};

// The DLMM contracts (factory, router, quoter, lens) are read from /data/deployments.json
// after a real launch. Until then it says { "launched": false } and the app shows pools as opening soon.
let dep = null;
export async function deployments() {
  if (dep) return dep;
  try { dep = await (await fetch('/data/deployments.json', { cache: 'no-cache' })).json(); } catch { dep = { launched: false }; }
  return dep;
}
