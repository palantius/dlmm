// OffRouter's Locksley tools (https://offrouter.org/v1/locksley/tools): the data side of Locksley-27b, OffRouter's
// model for Robinhood Chain (https://huggingface.co/OffRouter/locksley-27b). Free beta endpoints, no key. Used by
// api/locksley.js (the Locksley check on Stock Token pool pages) and api/mcp.js (the locksley_check tool).
const BASE = 'https://offrouter.org/v1/locksley/tools/';

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v, max = 200) => (typeof v === 'string' ? v.slice(0, max) : null);

/** One Locksley tool call: POST { args } -> its `result` object. */
export async function locksleyTool(name, args, { fetchImpl = fetch, timeoutMs = 8000 } = {}) {
  const r = await fetchImpl(BASE + name, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json', 'user-agent': 'palantius.app (+https://palantius.app)' },
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) throw new Error(`${name}: HTTP ${r.status}`);
  const j = await r.json();
  if (!j || typeof j.result !== 'object' || j.result === null) throw new Error(`${name}: no result`);
  return j.result;
}

/**
 * The Locksley check for a token address, ticker or company name: is it on Robinhood's official Stock Token list
 * (check_stock_token), and for an official one the reference stock's last close, minting and multiplier
 * (get_stock_quote) and recent company news (get_stock_news; stories that are only a price move are left out).
 */
export async function locksleyCheck(query, opts = {}) {
  const c = await locksleyTool('check_stock_token', { query }, opts);
  const contract = str(c.official_contract_for_ticker, 42) || (c.official === true && /^0x[0-9a-fA-F]{40}$/.test(query) ? query.toLowerCase() : null);
  const out = {
    official: c.official === true || !!c.official_contract_for_ticker,
    contract,
    ticker: str(c.ticker, 12),
    name: str(c.name, 80),
    issuer: str(c.issuer, 120),
    quote: null,
    news: [],
  };
  if (out.official && out.ticker) {
    const [q, n] = await Promise.allSettled([locksleyTool('get_stock_quote', { ticker: out.ticker }, opts), locksleyTool('get_stock_news', { ticker: out.ticker }, opts)]);
    if (q.status === 'fulfilled') {
      const v = q.value;
      out.quote = {
        refClose: num(v.reference_last_close_usd),
        refSource: str(v.reference, 120),
        refUpdated: str(v.reference_updated, 40),
        mintingOpen: typeof v.minting_open === 'boolean' ? v.minting_open : null,
        multiplier: num(v.multiplier),
      };
    }
    if (n.status === 'fulfilled' && Array.isArray(n.value.items)) {
      out.news = n.value.items
        .filter((i) => i && i.type !== 'price_move' && typeof i.url === 'string' && /^https:\/\/[^\s"'<>]+$/.test(i.url) && typeof i.headline === 'string')
        .slice(0, 3)
        .map((i) => ({ type: str(i.type, 24), headline: str(i.headline, 160), url: i.url.slice(0, 400), daysAgo: num(i.days_ago) }));
    }
  }
  return out;
}
