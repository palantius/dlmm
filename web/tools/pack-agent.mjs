// tools/pack-agent.mjs: makes agent/ self-contained. It copies the shared DLMM code the reference agent uses
// (js/dlmm/*.js, no tests) into agent/lib/dlmm/, byte for byte, so the agent folder can be downloaded on its own
// (palantius.app/agent/ and the public GitHub repo) and still use the exact code the MCP server uses.
//   node tools/pack-agent.mjs           write agent/lib/dlmm/
//   node tools/pack-agent.mjs --check   exit 1 if agent/lib/dlmm/ differs from js/dlmm/ (run before every ship)
import { readdirSync, readFileSync, writeFileSync, mkdirSync, existsSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(ROOT, 'js/dlmm');
const OUT = join(ROOT, 'agent/lib/dlmm');
const files = readdirSync(SRC).filter((f) => f.endsWith('.js')).sort();
const check = process.argv.includes('--check');

if (check) {
  const have = existsSync(OUT) ? readdirSync(OUT).filter((f) => f.endsWith('.js')).sort() : [];
  const bad = [];
  if (have.join() !== files.join()) bad.push(`files differ: js/dlmm has ${files.join(', ')}; agent/lib/dlmm has ${have.join(', ') || 'none'}`);
  for (const f of files) if (have.includes(f) && readFileSync(join(SRC, f), 'utf8') !== readFileSync(join(OUT, f), 'utf8')) bad.push(`${f} differs`);
  if (bad.length) { console.error(`agent/lib/dlmm is stale; run node tools/pack-agent.mjs\n  ${bad.join('\n  ')}`); process.exit(1); }
  console.log(`agent/lib/dlmm matches js/dlmm (${files.length} files)`);
} else {
  rmSync(OUT, { recursive: true, force: true });
  mkdirSync(OUT, { recursive: true });
  for (const f of files) writeFileSync(join(OUT, f), readFileSync(join(SRC, f)));
  console.log(`agent/lib/dlmm: ${files.join(', ')}`);
}
