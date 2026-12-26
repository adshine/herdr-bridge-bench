/**
 * Build times, sizes and line counts for both compilers.
 *
 *   node verify/measure.mjs [--runs 3] [--cold-runs 2] [--json out.json]
 *
 * Works on a copy in the temp folder. The one-line edit changes the number in bench_marker()
 * (src/api.cpp); each edited binary is asked for that number, so a stale build is an error.
 * "wall" depends on how busy the Mac is; "cpu" (user + system) depends on it much less.
 */
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { availableParallelism, loadavg, tmpdir } from 'node:os';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const option = (name, fallback) => { const i = process.argv.indexOf(name); return i < 0 ? fallback : process.argv[i + 1]; };
const RUNS = Number(option('--runs', 3)), COLD = Number(option('--cold-runs', 2));
const dir = mkdtempSync(join(tmpdir(), 'cpp-measure-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
for (const name of ['src', 'vendor', 'Makefile']) cpSync(join(root, name), join(dir, name), { recursive: true });

const run = (cmd, ...args) => {
  const r = spawnSync(cmd, args, { cwd: dir, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')}: ${r.stdout}${r.stderr}`);
  return r;
};
const build = (...targets) => {
  const { stderr } = run('/usr/bin/time', '-p', 'make', `-j${availableParallelism()}`, ...targets);
  const value = (name) => Number(new RegExp(`^${name} +([\\d.]+)`, 'm').exec(stderr)[1]);
  return { wall: value('real'), cpu: value('user') + value('sys') };
};
let marker = 100;
const edit = () => {
  // Apple's make 3.81 compares whole seconds, so an edit right after a build would go unnoticed.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1100);
  const file = join(dir, 'src/api.cpp'), text = readFileSync(file, 'utf8');
  const edited = text.replace(/return \d+; \/\/ BENCH_MARKER/, `return ${++marker}; // BENCH_MARKER`);
  if (edited === text) throw new Error('marker not found');
  writeFileSync(file, edited);
};
const checkMarker = (binary) => { const got = run(join(dir, 'build', binary), '--marker').stdout.trim(); if (got !== String(marker)) throw new Error(`${binary} is stale: ${got}, expected ${marker}`); };
const remove = (...paths) => paths.forEach((p) => rmSync(join(dir, 'build', p), { recursive: true, force: true }));
const median = (xs) => { const s = xs.toSorted((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

const results = { startedAt: new Date().toISOString(), loadAtStart: loadavg(), builds: {} };
function measure(name, runs, prepare, targets, binary) {
  const samples = [];
  for (let i = 0; i < runs; i++) {
    prepare();
    samples.push({ ...build(...targets), load: loadavg()[0] });
    if (binary) checkMarker(binary);
  }
  const wall = median(samples.map((s) => s.wall)), cpu = median(samples.map((s) => s.cpu));
  results.builds[name] = { wall, cpu, samples };
  console.log(`${name.padEnd(54)} wall ${wall.toFixed(2).padStart(6)} s   cpu ${cpu.toFixed(2).padStart(6)} s   runs ${runs}, load ${samples.map((s) => s.load.toFixed(0)).join(' ')}`);
}

measure('ftlc   everything from scratch', RUNS, () => { edit(); remove('bridge-ftlc'); }, ['ftlc'], 'bridge-ftlc');
measure('ftlc   everything from scratch, filling its cache', 1, () => { edit(); remove('bridge-ftlc', 'ftlc-cache'); }, ['ftlc-cache'], 'bridge-ftlc');
measure('ftlc   one-line edit, cache on', RUNS, edit, ['ftlc-cache'], 'bridge-ftlc');
measure('ftlc   nothing changed, cache on', RUNS, () => {}, ['ftlc-cache'], 'bridge-ftlc');
measure('clang  everything from scratch', COLD, () => { edit(); remove('clang', 'bridge-clang'); }, ['clang'], 'bridge-clang');
measure('clang  sqlite3.c alone', COLD, () => remove('clang/sqlite3.o'), ['build/clang/sqlite3.o']);
measure('clang  bridge from scratch, sqlite3.o kept', COLD, () => { edit(); readdirSync(join(dir, 'build/clang')).filter((f) => f !== 'sqlite3.o').forEach((f) => remove(`clang/${f}`)); }, ['clang'], 'bridge-clang');
measure('clang  one-line edit, other objects kept', RUNS, edit, ['clang'], 'bridge-clang');

results.sizes = {};
for (const binary of ['bridge-clang', 'bridge-ftlc']) {
  const file = join(dir, 'build', binary), stripped = `${file}.stripped`;
  cpSync(file, stripped);
  const strip = spawnSync('strip', [stripped], { encoding: 'utf8' });
  results.sizes[binary] = { bytes: statSync(file).size, stripped: strip.status === 0 ? statSync(stripped).size : null, stripMessage: strip.stderr.trim() };
}
// Counted as bench/run.mjs counts the other bridges: no blank lines, no whole-line comments.
const lines = (file) => readFileSync(file, 'utf8').replace(/^\s*\/\*[\s\S]*?\*\/\s*$/gm, '').split('\n').filter((l) => l.trim() && !l.trim().startsWith('//')).length;
results.linesOfCode = Object.fromEntries(readdirSync(join(root, 'src')).sort().map((f) => [f, lines(join(root, 'src', f))]));
results.totalLinesOfCode = Object.values(results.linesOfCode).reduce((a, b) => a + b, 0);
results.sqliteLines = readFileSync(join(root, 'vendor/sqlite/sqlite3.c'), 'utf8').split('\n').length - 1;
console.log(results.sizes, `bridge ${results.totalLinesOfCode} lines, sqlite3.c ${results.sqliteLines} lines`);
if (option('--json')) writeFileSync(option('--json'), JSON.stringify(results, null, 2) + '\n');
