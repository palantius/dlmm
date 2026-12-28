// Answers /api/forum/* and /api/pnl/* while the backend (bot/, on Fly) is not up; tools/backend.mjs points them there later.
export default function handler(req, res) {
  res.setHeader('cache-control', 'no-store');
  res.status(503).json({ ok: false, error: String(req.query?.of || req.url).includes('pnl') ? 'PnL cards open together with the first pools.' : 'The forum is not open yet. Pools, positions and swaps do not need it.' });
}
