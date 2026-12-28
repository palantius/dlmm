// Locksley check for a Stock Token on a Palantius pool page, read from OffRouter's Locksley tools
// (https://offrouter.org, model card https://huggingface.co/OffRouter/locksley-27b). The tools are the data side of
// Locksley-27b, OffRouter's model for Robinhood Chain; the endpoints are free in OffRouter's beta and need no key.
//
//   GET /api/locksley?token=0x... -> { ok, at, source, token, official, contract, ticker, name, issuer,
//                                      quote: { refClose, refSource, refUpdated, mintingOpen, multiplier } | null,
//                                      news: [{ type, headline, url, daysAgo }] }
//
// official: the address is on Robinhood's official Stock Token list (api.robinhood.com/rhj/assets). Only an official
// token gets the reference stock's last close (Chainlink's market-hours feed), minting, the multiplier and company news
// (earnings, splits, dividends, trading pauses). Read-only: nothing here signs, trades or gives buy or sell calls.
// Answers are cached at the edge for ten minutes (stale for an hour while one refresh runs). Shared code: _locksley.mjs.
import { locksleyCheck } from './_locksley.mjs';

export default async function handler(req, res) {
  res.setHeader('content-type', 'application/json; charset=utf-8');
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.statusCode = 405;
    res.setHeader('allow', 'GET');
    return res.end(JSON.stringify({ ok: false, error: 'GET this endpoint' }));
  }
  const token = String(new URL(req.url, 'http://x').searchParams.get('token') || '').toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(token)) {
    res.statusCode = 400;
    res.setHeader('cache-control', 'public, max-age=300');
    return res.end(JSON.stringify({ ok: false, error: 'token must be a 0x address' }));
  }
  try {
    const c = await locksleyCheck(token);
    res.statusCode = 200;
    res.setHeader('cache-control', 'public, max-age=60, s-maxage=600, stale-while-revalidate=3600');
    return res.end(JSON.stringify({ ok: true, at: new Date().toISOString(), source: 'OffRouter Locksley tools (beta)', token, ...c }));
  } catch (e) {
    res.statusCode = 502;
    res.setHeader('cache-control', 'public, max-age=10, s-maxage=30');
    return res.end(JSON.stringify({ ok: false, error: 'Locksley did not answer', detail: String((e && e.message) || e).slice(0, 120) }));
  }
}
