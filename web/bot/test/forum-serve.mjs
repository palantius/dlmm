// Local forum backend for the site dev server: node bot/test/forum-serve.mjs <dataDir> <port>, then run tools/dev.mjs
// with FORUM_URL=http://127.0.0.1:<port>. Badges come from the live beta (palantius.app/api/beta/status); every wallet may
// post. FORUM_ADMIN_KEY=<any test key> turns the moderator tools on (open /forum#k=<that key>).
import { createServer } from 'node:http';
import { verifyMessage } from 'viem';
import { createForum } from '../forum.mjs';
const badgeOf = async (a) => {
  const r = await fetch('https://palantius.app/api/beta/status?address=' + a, { signal: AbortSignal.timeout(4000) });
  const j = await r.json();
  return { holder: BigInt(j.balance || 0) > 0n, rank: j.rank, tester: !!j.tester };
};
const f = createForum({ verify: verifyMessage, badgeOf, dir: process.argv[2], adminKey: process.env.FORUM_ADMIN_KEY || '', log: console.log });
createServer((req, res) => { if (!f.handle(req, res)) { res.writeHead(404); res.end(); } }).listen(Number(process.argv[3]), () => console.log('forum on', process.argv[3]));
