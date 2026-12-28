#!/usr/bin/env node
// Points /api/forum/*, /api/pnl/* and /e/* at the backend, or closes them:  node tools/backend.mjs <on|off>
// Only turn it on once the Fly app palantius-bot belongs to you: whoever owns that name answers under palantius.app.
import { readFileSync, writeFileSync } from 'node:fs';
const on = process.argv[2] === 'on', F = new URL('../vercel.json', import.meta.url), B = 'https://your-backend.example';
if (!['on', 'off'].includes(process.argv[2])) { console.error('usage: backend.mjs <on|off>'); process.exit(1); }
if (on) { const r = await fetch(B + '/forum/threads').then((x) => x.json()).catch(() => null); if (!r?.ok) { console.error('The backend does not answer yet: nothing changed.'); process.exit(1); } }
const v = JSON.parse(readFileSync(F, 'utf8')), to = (path, off) => (on ? B + path : off);
v.rewrites = [
  { source: '/api/pnl/:path*', destination: to('/pnl/:path*', '/api/closed?of=pnl') },
  { source: '/api/forum/:path*', destination: to('/forum/:path*', '/api/closed?of=forum') },
  ...(on ? [{ source: '/e/:key.png', destination: B + '/e/:key.png' }, { source: '/e/:key', destination: B + '/e/:key' }] : []),
  ...v.rewrites.filter((r) => !/^\/(api\/(pnl|forum)|e)\//.test(r.source)),
];
writeFileSync(F, JSON.stringify(v, null, 2) + '\n');
console.log(on ? 'On: deploy the site to use it.' : 'Off: deploy the site to close it.');
