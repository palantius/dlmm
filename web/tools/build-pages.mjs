#!/usr/bin/env node
// Expands <!--@head-->, <!--@top:NAV-->, <!--@foot--> in pages/*.html into the site root, so every app page shares
// one header and footer without a framework. Run after editing partials or pages:  node tools/build-pages.mjs
// The /verify page also gets its properties table, vector count and runs from data/verify.json (<!--@verify-*-->),
// so updating a status is: edit data/verify.json, run this, commit, bash tools/ship.sh.
import { readFile, writeFile, readdir } from 'node:fs/promises';
const root = new URL('..', import.meta.url);
const part = async (n) => (await readFile(new URL(`partials/${n}.html`, root), 'utf8')).trim();
const [head, top, foot] = await Promise.all([part('head'), part('top'), part('foot')]);
const verify = verifyParts(JSON.parse(await readFile(new URL('data/verify.json', root), 'utf8')));
for (const f of (await readdir(new URL('pages/', root))).filter((x) => x.endsWith('.html'))) {
  let s = await readFile(new URL(`pages/${f}`, root), 'utf8');
  s = s.replace('<!--@head-->', head).replace('<!--@foot-->', foot).replace(/<!--@top:?(\w*)-->/, (_, nav) => nav ? top.replace(new RegExp(`<a href="/${nav}"(?=[ >])`, 'g'), `<a href="/${nav}" aria-current="page"`) : top);
  s = s.replace(/<!--@verify-([\w-]+)-->/g, (m, k) => (k in verify ? verify[k] : m));
  s = s.replace(/^<!doctype html>/i, (m) => `${m}\n<!-- built from pages/${f} by tools/build-pages.mjs: edit that file, not this one -->`);
  await writeFile(new URL(f, root), s);
  console.log('built', f);
}

function verifyParts(d) {
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const props = Array.isArray(d.properties) ? d.properties : [];
  const runs = Array.isArray(d.runs) ? d.runs : [];
  const n = Number.isFinite(d.vectors) ? d.vectors : null;
  const fmt = (x) => x.toLocaleString('en-US');
  const day = (iso) => { const t = new Date(iso); return Number.isNaN(+t) ? '' : `${t.getUTCDate()} ${t.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' })} ${t.getUTCFullYear()} UTC`; };
  const tone = (st) => ({ planned: 'plan', queued: 'plan', running: 'run', proved: 'ok', proven: 'ok', verified: 'ok', refuted: 'bad', disproved: 'bad', unresolved: 'dim' })[String(st || '').toLowerCase()] || 'plan';
  const rows = props.map((p) => `
          <tr><td class="vid mono">${esc(p.id)}</td><td class="var" data-l="Area">${esc(p.area)}</td><td class="vst"><b>${esc(p.title)}</b><span>${esc(p.statement)}</span></td><td class="vfn mono" data-l="Function">${esc(p.fn).replace(/::/g, '::<wbr>').replace(/_/g, '_<wbr>')}</td><td class="vss"><span class="vpill ${tone(p.status)}">${esc(p.status || 'Planned')}</span></td></tr>`).join('') + '\n        ';
  const runList = runs.length
    ? `<ul class="vfy-runs">${runs.map((r) => `<li><span class="mono">${esc(r.id || '')}</span>${r.date ? ` <span class="dim">${esc(day(r.date) || r.date)}</span>` : ''}${r.summary ? ` ${esc(r.summary)}` : ''}${r.url ? ` <a href="${esc(r.url)}" target="_blank" rel="noopener">Result</a>` : ''}</li>`).join('')}</ul>`
    : '<p>No run yet. The first run starts once the properties above are final; its link, summary and verification boundary will be listed here.</p>';
  return {
    count: String(props.length),
    vectors: n === null ? 'Pending' : fmt(n),
    'vectors-sentence': n === null ? 'the vector count is being finalized.' : `${fmt(n)} recorded vectors, all matched.`,
    runcount: String(runs.length),
    updated: esc(day(d.updated) || 'Pending'),
    rows,
    runs: runList,
  };
}
