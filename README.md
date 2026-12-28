# Palantius

![Palantius](web/og.jpg)

A discretized liquidity engine (DLMM) for Robinhood Chain (chain 4663). Each pool is a ladder of constant-sum bins priced
at `(1 + s)^(id - 2^23)`. A swap clears at one flat price inside the active bin, and a volatility accumulator raises the
fee as a trade crosses bins.

[palantius.app](https://palantius.app) · [Terminal](https://palantius.app/terminal) · [Dashboard](https://palantius.app/dashboard) · [Docs](https://palantius.app/docs) · [X](https://x.com/PalantiusApp) · [Telegram bot](https://t.me/palantius_bot)

> New software. The engine is a fork of Liquidity Book v2.2 by LFJ, and our own changes have had no separate audit.
> Use amounts you can afford to lose. Palantius is independent and not affiliated with Robinhood.

## Live contracts

| Contract | Address |
| --- | --- |
| LBFactory | `0xA8673C2E1c6775515C01506295c1075041a883fC` |
| LBRouter | `0x83e83170D419BBD29Ff8432eb72caA2C66EFd9e4` |
| LBQuoter | `0xCc73002603b1AF7B6febc94744866a3c87e0f389` |
| PalantiusLens | `0xFb444da2A184362365B2F5F31A09E07470160DEE` |
| LBPair implementation | `0x84E0ddD5579e06cc5Bd6dD43237e15247700CbFc` |

12 open bin-step presets, a 5% protocol share of fees, and 41 pools against USDG: ETH and 40 stock tokens. The records are
in `contracts/deployments/`.

## What is here

| Folder | What it is |
| --- | --- |
| `contracts/` | The engine: a Liquidity Book v2.2 fork (LFJ joe-v2, MIT) plus `PalantiusLens`. Foundry, solc 0.8.20 |
| `verification/` | A Rust reference of the bin math, matched to the Solidity on 8,454 recorded vectors, and the list of properties. 12 of 15 are proved with Aristotle, on the Rust reference and not on the deployed contracts |
| `web/js/dlmm/` | The browser's DLMM code: bin math, strategies, transaction building |
| `web/api/` | RPC proxy, stats and the MCP server (`mcp.js`, 9 tools that return unsigned transactions) |
| `web/agent/` | An agent you run yourself, on your own rules |
| `web/bot/` | Market indexer, forum, PnL cards and Telegram bot |
| `web/pages/`, `web/css/`, `web/js/` | The site: static pages, no framework |
| `art/` | Blender scripts for the gate, the columns, the doors and the card scenes |

What our fork changes: a 5% protocol share on every preset, every bin step open to anyone, two added steps (80 and
125 bps) and a read-only lens that returns pools, bins and positions in one call.

## Run it

```bash
cd web
node tools/dev.mjs            # http://localhost:7631
node tools/build-pages.mjs    # after editing pages/ or partials/
```

The market indexer needs an RPC URL and no secret:

```bash
cd web/bot && npm ci
DATA_DIR=/tmp/market RPC=<Robinhood Chain RPC> node market.mjs
```

`web/vercel.json` sends the forum, PnL and market routes to `your-backend.example`. Put the host of your own backend there.

## Tests

```bash
cd contracts && forge test
cd contracts && FOUNDRY_PROFILE=fork RH_RPC_URL=<RPC> FORK_BLOCK=<head - 5> forge test
cd web/bot && npm ci && node --test test/agent.test.mjs test/pnl.test.mjs test/forum.test.mjs
cd web/agent && npm ci && cd .. && node --test js/dlmm/test/{math,strategy,calls,withdraw,agent}.test.mjs tools/mcp.test.mjs agent/palantius-agent.test.mjs
cd verification && cargo test --release
```

## Token

`$PALANTIUS` on Robinhood Chain: `0x5c72b742ac5fa0bcda1ccffa13e7741cf22e9b92`. It has no claim on protocol fees, and no
part of the engine needs it.

## License

`contracts/` keeps LFJ's MIT license, in `contracts/LICENSE`. The libraries in `contracts/lib/` keep their own. `web/agent/` is MIT.
The other folders carry no license yet.
