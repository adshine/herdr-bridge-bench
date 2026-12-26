/** Builds the 1600x900 five-way card from results-5way.json, checks its layout, and saves a 3200x1800 PNG. */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const here = import.meta.dirname;
const { engines: R, hardware: hw, stages } = JSON.parse(readFileSync(join(here, 'results-5way.json'), 'utf8'));
const NAMES = { node: 'Node.js', rust: 'Rust', blood: 'Blood', 'cpp-clang': 'C++ Clang', 'cpp-ftlc': 'C++ FTLC' };
const int = (v) => Math.round(v).toLocaleString('en-US');
const one = (v) => v.toFixed(1);

const two = (v) => v.toFixed(2);

const panels = [
  ['Full clean build', 's', 'lower', (e) => e.cleanBuildS?.median, two],
  ['1-line edit to new build*', 's', 'lower', (e) => (e.oneLineBuildMs ?? e.oneLineCheckMs).median / 1000, two],
  ['Size to ship', 'MB', 'lower', (e) => e.sizeBytes.total / 1e6, one],
  ['Cold start', 'ms', 'lower', (e) => e.coldStartMs.median, one],
  ['RAM after load', 'MB', 'lower', (e) => e.activeRssMB.median, one],
  ['SQLite reads', 'req/s', 'higher', (e) => e.readPerSec.median, int],
  ['Writes + 60 WebSockets', 'writes/s', 'higher', (e) => e.writePerSec.median, int],
  ['Lines of code', '', 'lower', (e) => e.linesOfCode, int],
].map(([title, unit, better, get, fmt]) => {
  const max = Math.max(...Object.keys(NAMES).map((n) => get(R[n]) ?? 0));
  const rows = Object.entries(NAMES).map(([n, name]) => {
    const v = get(R[n]);
    return `<div class="row"><span class="name">${name}</span><span class="track">${v === undefined ? '' : `<i class="${n}" style="width:${(100 * v) / max}%"></i>`}</span><b>${v === undefined ? 'none' : fmt(v)}</b></div>`;
  }).join('');
  return `<section><h2><span>${title}</span><small>${unit ? `${unit}, ${better} is better` : 'our code only, no libraries'}</small></h2>${rows}</section>`;
}).join('');

const html = `<!doctype html><meta charset="utf-8"><title>Herdr Core Bridge benchmark</title><style>
:root{--ink:#191919;--muted:#5c5c5c;--line:#dedede;--track:#f1f1f1;--node:#257de0;--rust:#f47230;--blood:#00b894;--clang:#8a5cd6;--ftlc:#c2257e}
*{box-sizing:border-box;margin:0}
body{width:1600px;height:900px;padding:44px 64px 44px;background:#fff;color:var(--ink);font-family:"Helvetica Neue",Helvetica,Arial,sans-serif;display:flex;flex-direction:column;overflow:hidden}
h1{font-size:50px;line-height:58px;font-weight:700;letter-spacing:-1.2px}
.sub{font-size:24px;line-height:32px;color:var(--muted);margin-top:8px}
main{flex:1;display:grid;grid-template-columns:repeat(4,1fr);grid-template-rows:1fr 1fr;column-gap:44px;row-gap:22px;margin:30px 0 22px}
section{border-top:2px solid var(--ink);padding-top:16px}
h2{font-size:24px;line-height:30px;font-weight:700;white-space:nowrap}
h2 small{display:block;font-size:17px;line-height:24px;font-weight:400;color:var(--muted)}
.row{display:grid;grid-template-columns:96px 1fr 80px;align-items:center;column-gap:10px;height:40px;font-size:19px;white-space:nowrap}
h2+.row{margin-top:8px}
.track{height:22px;background:var(--track);border-radius:0 4px 4px 0}
.track i{display:block;height:22px;min-width:2px;border-radius:0 4px 4px 0}
.node{background:var(--node)}.rust{background:var(--rust)}.blood{background:var(--blood)}.cpp-clang{background:var(--clang)}.cpp-ftlc{background:var(--ftlc)}
b{font-size:23px;text-align:right;font-variant-numeric:tabular-nums}
footer{border-top:1px solid var(--line);padding-top:16px;font-size:17px;line-height:25px;color:var(--muted)}
</style><body><header><h1>Herdr Core Bridge, Part 2: now with C++ from two compilers</h1>
<p class="sub">Same HTTP + SQLite WAL + 60-client WebSocket + subprocess contract. All five passed the same 42 checks.</p></header>
<main>${panels}</main>
<footer><p>${hw.chip}, ${hw.ramGB} GB, macOS ${hw.macOS.split(' ')[0]}. Medians on a Mac in normal use (median load ${Math.round(stages.build.medianLoadAtSteps)} for builds, ${Math.round(stages.speed.medianLoadAtSteps)} for speed). RAM is RSS. Node size includes its runtime.</p>
<p>*Node: syntax check only. Blood: tiny file, ${one(R.blood.oneLineHubBuildMs.median / 1000)} s in a larger one. Blood v0.0.23 (pre-alpha) has its own SQLite; the rest run the C library. FTLC 0.4.23 on Mac is experimental.</p></footer>
<script>
const bad=[];const box=e=>e.getBoundingClientRect();
for(const e of document.querySelectorAll('h1,.sub,h2,h2 span,h2 small,.name,b,footer p,section,footer')){const r=box(e);if(e.scrollWidth>e.clientWidth+1&&e.clientWidth)bad.push('clip '+e.textContent);if(r.right>1600-63||r.bottom>900-40||r.left<63)bad.push('edge '+e.textContent)}
for(const r of document.querySelectorAll('.row')){const [a,t,b]=[...r.children].map(e=>{const g=document.createRange();g.selectNodeContents(e);return e.className==='track'?box(e):g.getBoundingClientRect()});if(a.right>t.left||t.right>b.left)bad.push('overlap '+r.textContent)}
for(const s of document.querySelectorAll('section'))if(box(s.lastElementChild).bottom>box(s).bottom)bad.push('tall '+s.textContent);
if(box(document.querySelector('main')).bottom>box(document.querySelector('footer')).top)bad.push('footer overlap');
document.body.dataset.layout=JSON.stringify({bad,w:innerWidth,h:innerHeight,footer:box(document.querySelector('footer')).bottom});
</script></body>`;
const file = join(here, 'card-5way.html');
writeFileSync(file, html);
const profile = mkdtempSync(join(tmpdir(), 'card-'));
const chrome = (...args) => execFileSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ['--headless=new', `--user-data-dir=${profile}`, '--no-first-run', '--hide-scrollbars', '--force-device-scale-factor=2', '--window-size=1600,900', ...args, pathToFileURL(file).href],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 60_000 });
try {
  const layout = JSON.parse(/data-layout="([^"]*)"/.exec(chrome('--dump-dom'))[1].replaceAll('&quot;', '"'));
  console.log(layout);
  chrome(`--screenshot=${join(here, 'herdr-bridge-benchmark-5way-card.png')}`);
  if (layout.bad.length) process.exitCode = 1;
} finally {
  rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
}
