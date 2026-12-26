/**
 * One benchmark for all three bridges.
 *
 *   node run.mjs build      clean release builds (timed), leaves the binaries in the work folder
 *   node run.mjs check      one-line edit checks (timed), sizes and line counts
 *   node run.mjs contract   functional test, all engines, same JSON shapes
 *   node run.mjs speed      cold start, memory, throughput, latency
 *   node run.mjs production read-only size and memory of the installed Herdr Pocket bridge
 *   node run.mjs clean      delete the work folder
 *
 * Each stage adds its part to results.json. `--quick` shortens a stage and saves nothing.
 *
 * `--5way` runs the same stages for five bridges (adds C++ built with Clang and with FTLC), writes
 * results-5way.json instead, uses its own work folder, and adds two stages:
 *   node run.mjs edit --5way   one-line edits up to a new binary, wall and CPU time
 *   node run.mjs slow --5way   200 WebSocket clients that stop reading during a burst
 *
 * Engines run one at a time, each fully stopped before the next. The order rotates every pass so
 * background load on the Mac is shared between them instead of landing on one engine.
 */
import { execFile, execFileSync, fork, spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { cpus, loadavg, tmpdir, totalmem } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HttpConn, load, openWs, openWsOrThrow, percentiles, request, sleep } from './lib/net.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const FIVE = process.argv.includes('--5way');
const WORK = join(tmpdir(), 'bridge-bench') + (FIVE ? '-5way' : '');
const BLOOD = join(process.env.HOME, '.blood/bin/blood');
const FTLC = join(process.env.HOME, '.ftlc/bin/ftlc');
const QUICK = process.argv.includes('--quick');
const PORT = Number(process.env.PORT ?? 18790);
const STAGE = process.argv[2];
const ONLY = process.env.ENGINE;
const N = QUICK
  ? { passes: 1, cold: 2, clean: 1, check: 2, edit: 1, slow: 1 }
  : { passes: 15, cold: 10, clean: 3, check: 5, edit: 5, slow: 5 };
const READS = 2000, WRITES = 500, CONCURRENCY = 16, SUBSCRIBERS = 60, PINGS = 500, EXECS = 20, PANES = 50, WARMUP = 500;
const FANOUTS = 200, SLOW_CLIENTS = 200, SLOW_BURSTS = 4, SLOW_LINES = 10_000;

const median = (xs) => { const s = xs.toSorted((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const summary = (runs) => ({ median: median(runs), min: Math.min(...runs), max: Math.max(...runs), runs });
const out = (cmd, ...args) => execFileSync(cmd, args, { encoding: 'utf8' }).trim();
const log = (...a) => console.log(new Date().toTimeString().slice(0, 8), `[load ${loadavg()[0].toFixed(1)}]`, ...a);
/** One clock shared by every process on this Mac. */
const hrNow = () => Number(process.hrtime.bigint()) / 1e6;
const rotate = (xs, n) => xs.map((_, i) => xs[(i + n) % xs.length]);

if (STAGE === 'clean') { rmSync(WORK, { recursive: true, force: true }); process.exit(0); }
mkdirSync(WORK, { recursive: true });
// Builds and one-line edits happen on copies, so the bridge folders are never touched.
if (STAGE === 'build' || !existsSync(join(WORK, 'node-bridge'))) for (const name of ['node-bridge', 'rust-bridge', 'blood-bridge', ...(FIVE ? ['cpp-clang-bridge', 'cpp-ftlc-bridge'] : [])]) {
  rmSync(join(WORK, name), { recursive: true, force: true });
  cpSync(join(ROOT, name.replace(/^cpp-.*/, 'cpp-bridge')), join(WORK, name), { recursive: true, filter: (p) => !/\/(target|build|\.blood|\.git)$/.test(p) });
}
const dir = (e) => join(WORK, `${e}-bridge`);
const cargoTarget = (n) => join(WORK, `cargo-target-${n}`);
const bloodCache = (n) => join(WORK, `blood-cache-${n}`);

/** Wall and CPU (user + system) milliseconds. bash's `time` is used because Node cannot see a child's CPU time. */
function timed(cmd, args, cwd, env = {}) {
  const r = spawnSync('/bin/bash', ['-c', 'TIMEFORMAT="TIMED %3R %3U %3S"; time "$@"', 'timed', cmd, ...args], { cwd, env: { ...process.env, ...env }, encoding: 'utf8', maxBuffer: 1 << 26 });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed:\n${r.stdout}${r.stderr}`);
  const [wall, user, sys] = /^TIMED ([\d.]+) ([\d.]+) ([\d.]+)$/m.exec(r.stderr).slice(1).map(Number);
  return { ms: wall * 1000, cpuMs: (user + sys) * 1000, load: loadavg()[0] };
}

const BIN = join(WORK, 'bin');
const cpp = (compiler) => {
  const cwd = () => dir(`cpp-${compiler}`);
  const build = () => timed('make', ['-j10', compiler], cwd());
  return {
    prepare: () => rmSync(join(cwd(), 'build'), { recursive: true, force: true }),
    build, built: () => join(cwd(), `build/bridge-${compiler}`),
    // Apple's make 3.81 compares whole seconds, so an edit right after a build would go unnoticed.
    edits: { oneLineBuild: { settle: 1100, run: build, prove: (n) => { if (out(join(cwd(), `build/bridge-${compiler}`), '--marker') !== String(n)) throw new Error(`${compiler}: stale binary`); } } },
    marker: 'src/api.cpp', edit: (s, n) => s.replace(/return \d+; \/\/ BENCH_MARKER/, `return ${n}; // BENCH_MARKER`),
    cmd: [join(BIN, `cpp-${compiler}`)],
  };
};
const cargo = (verb, target, ...flags) => timed('cargo', [verb, '--locked', '--offline', ...flags], dir('rust'), { CARGO_TARGET_DIR: cargoTarget(target) });
const blood = (cache, ...args) => timed(BLOOD, args, dir('blood'), { BLOOD_CACHE_DIR: bloodCache(cache) });
const bloodBuild = (n) => blood(n, 'build', 'bridge.main', '-o', join(WORK, `blood-bin-${n}`));

const ENGINES = {
  ...(FIVE ? { 'cpp-clang': cpp('clang'), 'cpp-ftlc': cpp('ftlc') } : {}),
  rust: {
    prepare: (n) => rmSync(cargoTarget(n), { recursive: true, force: true }),
    build: (n) => cargo('build', n, '--release'), built: () => join(cargoTarget(0), 'release/rust-bridge'),
    check: () => cargo('check', 'check'),
    edits: { oneLineBuild: { run: () => cargo('build', 0, '--release') }, oneLineDebugBuild: { run: () => cargo('build', 'debug') } },
    marker: 'src/bench.rs', edit: (s, n) => s.replace(/^ {4}\d+ \/\/ BENCH_MARKER/m, `    ${n} // BENCH_MARKER`),
    cmd: [process.env.RUST_BIN ?? (FIVE ? join(BIN, 'rust') : join(cargoTarget(0), 'release/rust-bridge'))],
  },
  blood: {
    // Dependency source is fetched before timing, as cargo's crates already are.
    prepare: (n) => { rmSync(bloodCache(n), { recursive: true, force: true }); blood(n, 'pkg', 'fetch'); },
    build: bloodBuild, built: () => join(WORK, 'blood-bin-0'),
    check: () => blood('check', 'check'),
    // The marker sits in a tiny module, Blood's best case, so an edit in the larger hub module is timed too.
    edits: { oneLineBuild: { run: () => bloodBuild(0) }, oneLineHubCheck: { run: () => blood('check', 'check'), hub: true }, oneLineHubBuild: { run: () => bloodBuild(0), hub: true } },
    hub: { marker: 'src/hub.blood', edit: (s, n) => s.replace('16_777_216', String(16_777_216 + n)) },
    marker: 'src/marker.blood', edit: (s, n) => s.replace(/-> i64 \{ \d+ \}/, `-> i64 { ${n} }`),
    cmd: [process.env.BLOOD_BIN ?? (FIVE ? join(BIN, 'blood') : join(WORK, 'blood-bin-0'))],
  },
  node: {
    check: () => timed(process.execPath, ['--check', 'src/marker.mjs'], dir('node')),
    marker: 'src/marker.mjs', edit: (s, n) => s.replace(/return \d+; \/\/ BENCH_MARKER/, `return ${n}; // BENCH_MARKER`),
    cmd: [process.execPath, '--disable-warning=ExperimentalWarning', join(dir('node'), 'src/main.mjs')],
  },
};
const NAMES = Object.keys(ENGINES).filter((e) => !ONLY || e === ONLY);

let dbCount = 0;
const freshDb = () => join(mkdtempSync(join(WORK, `db${dbCount++}-`)), 'bridge.sqlite');
const live = new Set();
async function launch(engine, db) {
  const [cmd, ...args] = ENGINES[engine].cmd;
  let stderr = '';
  const t0 = performance.now();
  const child = spawn(cmd, [...args, '--port', String(PORT), '--db', db], { stdio: ['ignore', 'ignore', 'pipe'] });
  live.add(child);
  child.stderr.on('data', (d) => { stderr += d; });
  child.exited = new Promise((r) => child.once('exit', (code, signal) => { live.delete(child); r(code ?? signal); }));
  const health = request('GET', '/health', undefined, null);
  while (performance.now() - t0 < 20_000) {
    if (child.exitCode !== null) throw new Error(`${engine} exited early: ${stderr}`);
    try {
      const conn = await HttpConn.open(PORT);
      const { status, body } = await conn.send(health);
      const ms = performance.now() - t0;
      conn.close();
      if (status === 200) {
        const { engine: name } = JSON.parse(body);
        if (name !== engine) throw new Error(`port ${PORT} is served by ${name}`);
        return { child, ms };
      }
    } catch (err) {
      if (err.code !== 'ECONNREFUSED') throw err;
    }
    await sleep(1);
  }
  throw new Error(`${engine} did not become healthy: ${stderr}`);
}
async function stop(child, signal = 'SIGTERM') {
  child.kill(signal);
  const killer = setTimeout(() => child.kill('SIGKILL'), 10_000);
  const code = await child.exited;
  clearTimeout(killer);
  return code;
}
function memory(pid) {
  const rssMB = Number(out('ps', '-o', 'rss=', '-p', String(pid))) / 1024;
  const text = out('/usr/bin/footprint', '-f', 'bytes', '-p', String(pid));
  const footprintMB = Number(/Footprint: (\d+) B/.exec(text)[1]) / 1048576;
  return { rssMB, footprintMB };
}
const pane = (i) => ({ id: `pane-${i}`, workspace_id: 'w1', title: `Pane ${i}: build and test`, cwd: `/Users/dev/projects/app-${i}` });
const nextMsg = (cp, key) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => { cp.off('message', on); reject(new Error(`subscribers: no "${key}" within 30 s`)); }, 30_000);
  const on = (m) => { if (key in m) { clearTimeout(timer); cp.off('message', on); resolve(m); } };
  cp.on('message', on);
});

/** The shape of a value: keys (sorted) and types, without the values. */
const shape = (v) => Array.isArray(v) ? [v.length ? shape(v[0]) : 'empty']
  : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, shape(v[k])])) : typeof v;

async function smoke(engine) {
  const checks = [], shapes = {};
  const ok = (name, pass, detail) => { checks.push({ name, pass: Boolean(pass) }); if (!pass) log(`FAIL ${engine}: ${name}`, detail ?? ''); };
  const db = freshDb();
  let { child } = await launch(engine, db);
  const one = async (...a) => { const c = await HttpConn.open(PORT); try { return await c.json(...a); } finally { c.close(); } };
  const call = async (label, want, ...a) => { const r = await one(...a); shapes[label] = shape(r.json); ok(`${label} is ${want}`, r.status === want, `${r.status} ${JSON.stringify(r.json)}`); return r.json; };

  await call('GET /health without a token', 200, 'GET', '/health', undefined, null);
  for (const [m, p] of [['GET', '/v1/panes'], ['POST', '/v1/panes'], ['POST', '/v1/panes/a/rename'], ['POST', '/v1/panes/a/messages'], ['GET', '/v1/panes/a/messages'], ['POST', '/v1/exec']])
    for (const [label, auth] of [['no token', null], ['wrong token', 'Bearer nope']])
      ok(`401 ${m} ${p} with ${label}`, (await one(m, p, m === 'POST' ? {} : undefined, auth)).status === 401);
  ok('401 /ws with no token', (await openWs(PORT, null)).status === 401);
  ok('401 /ws with a wrong token', (await openWs(PORT, 'nope')).status === 401);

  const clients = await Promise.all(Array.from({ length: SUBSCRIBERS }, async () => {
    const ws = await openWsOrThrow(PORT), log = [];
    ws.onText = (t) => log.push(t.toString());
    return { ws, log };
  }));
  const text = 'quote " slash \\ newline \n emoji 🩸 \'; DROP TABLE panes;--';
  const made = await call('POST /v1/panes', 201, 'POST', '/v1/panes', { ...pane(1), title: text });
  ok('pane text round trips, status idle', made.pane?.title === text && made.pane?.status === 'idle');
  await call('POST /v1/panes again (duplicate)', 409, 'POST', '/v1/panes', pane(1));
  await call('POST second pane', 201, 'POST', '/v1/panes', pane(2));
  await sleep(5);
  const renamed = await call('POST rename', 200, 'POST', '/v1/panes/pane-1/rename', { title: 'renamed' });
  ok('rename answers paneId and title', renamed.paneId === 'pane-1' && renamed.title === 'renamed');
  await call('POST rename of a missing pane', 404, 'POST', '/v1/panes/none/rename', { title: 'x' });
  const list = await call('GET /v1/panes', 200, 'GET', '/v1/panes');
  ok('panes are newest first', list.panes?.map((p) => p.id).join() === 'pane-1,pane-2');
  const ids = [];
  for (let i = 0; i < 60; i++) ids.push((await one('POST', '/v1/panes/pane-1/messages', { role: i % 2 ? 'agent' : 'user', body: `m${i}` })).json.messageId);
  ok('60 messages get rising ids', ids.every((v, i) => Number.isInteger(v) && (!i || v > ids[i - 1])));
  await call('POST message', 201, 'POST', '/v1/panes/pane-2/messages', { role: 'user', body: text });
  await call('POST message to a missing pane', 404, 'POST', '/v1/panes/none/messages', { role: 'user', body: 'x' });
  const latest = await call('GET messages', 200, 'GET', '/v1/panes/pane-1/messages');
  ok('default limit is 50, newest kept', latest.messages?.length === 50 && latest.messages.at(-1).id === ids.at(-1));
  const five = await call('GET messages?limit=5', 200, 'GET', '/v1/panes/pane-1/messages?limit=5');
  ok('limit=5 gives the latest five', five.messages?.map((m) => m.id).join() === ids.slice(-5).join());
  const ran = await call('POST /v1/exec seq 1 200', 200, 'POST', '/v1/exec', { cmd: 'seq', args: ['1', '200'] });
  ok('exec reports 200 lines, 692 bytes', ran.lines === 200 && ran.bytes === 692);
  ok('exec refuses other programs', (await one('POST', '/v1/exec', { cmd: 'sh', args: ['-c', 'id'] })).status === 400);

  const want = 2 + 1 + 61 + 200;
  for (let i = 0; i < 1000 && clients.some((c) => c.log.length < want); i++) await sleep(5);
  ok(`all ${SUBSCRIBERS} clients got ${want} events in the same order`, clients.every((c) => c.log.length === want && c.log.join() === clients[0].log.join()));
  const events = clients[0].log.map((t) => JSON.parse(t));
  for (const type of ['pane_created', 'pane_renamed', 'pane_message', 'exec_chunk']) shapes[`event ${type}`] = shape(events.find((e) => e.type === type) ?? {});
  ok('exec lines arrive in order', events.filter((e) => e.type === 'exec_chunk').every((e, i) => e.line === String(i + 1) && e.seq === i));
  const pong = await new Promise((r) => { clients[0].ws.onText = (t) => r(t.toString()); clients[0].ws.send('{"type":"ping","ts":1760000000123}'); });
  ok('ping gets a matching pong', pong === '{"type":"pong","ts":1760000000123}', pong);

  const state = async () => JSON.stringify([(await one('GET', '/v1/panes')).json, (await one('GET', '/v1/panes/pane-1/messages?limit=1000')).json]);
  const before = await state();
  clients.forEach((c) => c.ws.socket.destroy());
  ok('SIGTERM exits with 0', (await stop(child)) === 0);
  ({ child } = await launch(engine, db));
  ok('same data after a restart', (await state()) === before);
  await stop(child, 'SIGKILL');
  ({ child } = await launch(engine, db));
  ok('same data after kill -9', (await state()) === before);
  await stop(child);
  ok('the file is in WAL mode', out('sqlite3', db, 'pragma journal_mode') === 'wal');
  ok('sqlite3 integrity_check is ok', out('sqlite3', db, 'pragma integrity_check') === 'ok');
  return { passed: checks.filter((c) => c.pass).length, total: checks.length, checks, shapes };
}

async function pass(engine) {
  const r = { loadAtStart: loadavg()[0] };
  const { child } = await launch(engine, freshDb());
  r.idle = memory(child.pid);
  const conn = await HttpConn.open(PORT);
  for (let i = 0; i < PANES; i++) if ((await conn.json('POST', '/v1/panes', pane(i))).status !== 201) throw new Error('seed failed');
  const read = request('GET', '/v1/panes');
  const body = 'Running the test suite now. 42 of 118 files done, no failures so far. Next: update the pane store and re-run.';
  const write = (i) => request('POST', `/v1/panes/pane-${i % PANES}/messages`, { role: i % 2 ? 'agent' : 'user', body: `${i} ${body}` });
  await load(PORT, WARMUP, CONCURRENCY, () => read, 200);
  await load(PORT, WARMUP, CONCURRENCY, write, 201);

  r.read = await load(PORT, READS, CONCURRENCY, () => read, 200);

  const subs = fork(join(HERE, 'lib/subscribers.mjs'), [String(PORT), String(SUBSCRIBERS)]);
  live.add(subs);
  await nextMsg(subs, 'ready');
  const report = async () => { const m = nextMsg(subs, 'report'); subs.send({ report: true }); return (await m).report; };
  /** Resets the counters; the returned function waits until each subscriber has `n` events. */
  const arm = async (n) => {
    const armed = nextMsg(subs, 'armed');
    const done = nextMsg(subs, 'done').catch((e) => e);
    subs.send({ expect: n });
    await armed;
    return async () => { const m = await done; if (m instanceof Error) throw m; return m; };
  };

  const writesDelivered = await arm(WRITES);
  const start = hrNow();
  r.write = await load(PORT, WRITES, CONCURRENCY, write, 201);
  r.write.allDeliveredMs = (await writesDelivered()).done - start;
  const { events, ...delivery } = await report();
  const ids = events.map((e) => e.message.id);
  r.write.delivery = { ...delivery, expected: WRITES * SUBSCRIBERS, uniqueIds: new Set(ids).size, inCommitOrder: ids.every((v, i) => !i || v > ids[i - 1]) };
  const d = r.write.delivery;
  if (d.deliveries !== d.expected || !d.identicalOrder || !d.inCommitOrder || d.uniqueIds !== WRITES || d.stillOpen !== SUBSCRIBERS) throw new Error(`bad delivery: ${JSON.stringify(d)}`);

  if (FIVE) {
    const lags = [];
    for (let i = 0; i < FANOUTS; i++) {
      const delivered = await arm(1), t = hrNow();
      if ((await conn.send(write(i))).status !== 201) throw new Error('fan-out write failed');
      lags.push((await delivered()).done - t);
    }
    r.fanout = percentiles(lags);
  }

  const ws = await openWsOrThrow(PORT);
  const rtts = [];
  for (let i = 0; i < PINGS + 50; i++) {
    const t = performance.now();
    await new Promise((resolve) => { ws.onText = resolve; ws.send(`{"type":"ping","ts":${i}}`); });
    if (i >= 50) rtts.push(performance.now() - t);
  }
  ws.socket.destroy();
  r.ping = percentiles(rtts);

  const exec = request('POST', '/v1/exec', { cmd: 'seq', args: ['1', '200'] });
  const linesDelivered = await arm(EXECS * 200);
  const execMs = [];
  for (let i = 0; i < EXECS; i++) {
    const t = performance.now();
    const res = await conn.send(exec);
    execMs.push(performance.now() - t);
    if (res.status !== 200 || JSON.parse(res.body).lines !== 200) throw new Error(`exec: ${res.status} ${res.body}`);
  }
  r.exec = { medianMs: median(execMs), deliveries: (await linesDelivered()).total };

  r.active = memory(child.pid);
  conn.close();
  subs.kill();
  live.delete(subs);
  r.exit = await stop(child);
  return r;
}

async function slowClients(engine) {
  const r = { loadAtStart: loadavg()[0] };
  const { child } = await launch(engine, freshDb());
  const clients = fork(join(HERE, 'lib/slow-clients.mjs'), [String(PORT), String(SLOW_CLIENTS)]);
  live.add(clients);
  await nextMsg(clients, 'paused');
  const expected = SLOW_BURSTS * SLOW_LINES;
  const exec = request('POST', '/v1/exec', { cmd: 'seq', args: ['1', String(SLOW_LINES)] }), health = request('GET', '/health', undefined, null);
  let peakRss = 0, bursting = true;
  const sample = () => new Promise((resolve) => execFile('ps', ['-o', 'rss=', '-p', String(child.pid)], (_, text) => { peakRss = Math.max(peakRss, Number(text) / 1024); resolve(); }));
  const sampler = (async () => { while (bursting) { await sample(); await sleep(25); } })();
  const healthMs = [];
  const prober = (async () => { const c = await HttpConn.open(PORT); while (bursting) { const t = performance.now(); await c.send(health); healthMs.push(performance.now() - t); await sleep(5); } c.close(); })();
  const t0 = performance.now();
  const replies = await Promise.all(Array.from({ length: SLOW_BURSTS }, async () => { const c = await HttpConn.open(PORT); try { return await c.send(exec); } finally { c.close(); } }));
  r.execMs = performance.now() - t0;
  if (replies.some((a) => a.status !== 200 || JSON.parse(a.body).lines !== SLOW_LINES)) throw new Error(`${engine}: exec failed under slow clients`);
  await sleep(500);
  r.whilePaused = memory(child.pid);
  const settled = nextMsg(clients, 'settled');
  clients.send({ resume: expected });
  Object.assign(r, (await settled).settled);
  bursting = false;
  await Promise.all([sampler, prober]);
  await sleep(1000);
  r.after = memory(child.pid);
  r.peakFootprintMB = Number(/phys_footprint_peak: (\d+) B/.exec(out('/usr/bin/footprint', '-f', 'bytes', '-p', String(child.pid)))[1]) / 1048576;
  r.peakRssMB = Math.max(peakRss, r.whilePaused.rssMB);
  r.healthMaxMs = Math.max(...healthMs);
  clients.kill();
  live.delete(clients);
  r.exit = await stop(child);
  return r;
}

/** A server that does no work: shows how fast this load client can go on the Mac right now. */
async function startCeiling() {
  const cp = fork(join(HERE, 'lib/ceiling.mjs'), ['7441']);
  live.add(cp);
  const port = await new Promise((r) => cp.once('message', r));
  const req = request('GET', '/v1/panes');
  const probe = async () => (await load(port, READS, CONCURRENCY, () => req, 200)).perSec;
  for (let i = 0; i < 5; i++) await probe();
  return { probe, stop: () => { cp.kill(); live.delete(cp); } };
}
/** Waits out busy spells. It never looks at a bridge, so it cannot favour one. */
const QUIET_REQ_PER_SEC = 50_000;
const GATE_BUDGET_MS = FIVE ? 600_000 : 40_000;

/** `--5way` only: before each timed step, waits until most of the CPU is idle. Like the gate, it never looks at a bridge. */
const IDLE_WANTED = 0.6, IDLE_BUDGET_MS = 45 * 60_000;
const idleLog = [];
let idleWaited = 0;
async function calm() {
  if (!FIVE || QUICK) return;
  const ticks = () => cpus().reduce(([idle, all], { times: t }) => [idle + t.idle, all + t.idle + t.user + t.sys + t.nice + t.irq], [0, 0]);
  const t0 = performance.now();
  for (let good = 0; ;) {
    const [i0, a0] = ticks();
    await sleep(700);
    const [i1, a1] = ticks(), idle = (i1 - i0) / (a1 - a0);
    good = idle >= IDLE_WANTED ? good + 1 : 0;
    if (good === 2 || idleWaited + performance.now() - t0 > IDLE_BUDGET_MS) { idleLog.push({ idle, load: loadavg()[0], calm: good === 2 }); break; }
  }
  idleWaited += performance.now() - t0;
}

/** Non-blank, non-comment source lines, without tests, counted the same way for each language. */
function linesOfCode(engine) {
  const src = join(dir(engine), 'src');
  let count = 0;
  for (const f of readdirSync(src).filter((f) => !/_tests\.blood$/.test(f))) {
    let text = readFileSync(join(src, f), 'utf8');
    text = text.replace(/^#\[cfg\(test\)\]\nmod tests \{[\s\S]*$/m, '').replace(/^test "[\s\S]*?^\}\n?/gm, '').replace(/^\s*\/\*[\s\S]*?\*\/\s*$/gm, '');
    count += text.split('\n').filter((l) => l.trim() && !l.trim().startsWith('//')).length;
  }
  return count;
}

process.on('exit', () => { live.forEach((c) => c.kill('SIGKILL')); });
process.on('SIGINT', () => process.exit(130));
process.on('SIGTERM', () => process.exit(143));

const FILE = join(HERE, FIVE ? 'results-5way.json' : 'results.json');
const results = existsSync(FILE) ? JSON.parse(readFileSync(FILE, 'utf8')) : {};
results.hardware = {
  chip: out('sysctl', '-n', 'machdep.cpu.brand_string'), cores: Number(out('sysctl', '-n', 'hw.ncpu')), ramGB: totalmem() / 2 ** 30,
  macOS: `${out('sw_vers', '-productVersion')} (${out('sw_vers', '-buildVersion')})`,
  node: process.version, rustc: out('rustc', '--version'), blood: out(BLOOD, '--version'),
};
if (FIVE) Object.assign(results.hardware, { clang: out('clang', '--version').split('\n')[0], ftlc: out(FTLC, '--version').split('\n')[0] });
results.config = { ...N, READS, WRITES, CONCURRENCY, SUBSCRIBERS, PINGS, EXECS, PANES, WARMUP, ...(FIVE ? { FANOUTS, SLOW_CLIENTS, SLOW_BURSTS, SLOW_LINES } : {}) };
results.engines ??= {};
const R = results.engines;
for (const e of NAMES) R[e] ??= {};
const stage = { startedAt: new Date().toISOString(), power: out('pmset', '-g', 'batt').split('\n')[0], loadAverageAtStart: loadavg() };

const STAGES = {
  async build() {
    const builds = NAMES.filter((e) => ENGINES[e].build);
    const runs = Object.fromEntries(builds.map((e) => [e, []]));
    for (let i = 0; i < N.clean; i++) for (const e of rotate(builds, i)) {
      ENGINES[e].prepare(i);
      await calm();
      runs[e].push(ENGINES[e].build(i));
      log(`clean release build ${e}: ${(runs[e].at(-1).ms / 1000).toFixed(2)} s, CPU ${(runs[e].at(-1).cpuMs / 1000).toFixed(2)} s`);
    }
    for (const e of builds) {
      R[e].cleanBuildS = summary(runs[e].map((r) => r.ms / 1000));
      if (FIVE) { R[e].cleanBuildCpuS = summary(runs[e].map((r) => r.cpuMs / 1000)); R[e].cleanBuildLoad = runs[e].map((r) => r.load); }
    }
    // The measured binaries are kept apart from the ones the edit stage rebuilds.
    if (FIVE) { mkdirSync(BIN, { recursive: true }); for (const e of builds) cpSync(ENGINES[e].built(), join(BIN, e)); }
    R.node.cleanBuildS = null;
  },

  async check() {
    const checked = NAMES.filter((e) => ENGINES[e].check);
    const runs = Object.fromEntries(checked.map((e) => [e, []]));
    const file = (e) => join(dir(e), ENGINES[e].marker);
    const markers = Object.fromEntries(checked.map((e) => [e, readFileSync(file(e), 'utf8')]));
    if (!existsSync(bloodCache('check'))) ENGINES.blood.prepare('check');
    for (const e of checked) ENGINES[e].check();
    for (let i = 0; i < N.check; i++) for (const e of rotate(checked, i)) {
      const edited = ENGINES[e].edit(markers[e], 100 + i);
      if (edited === markers[e]) throw new Error(`${e}: marker not found`);
      await calm();
      writeFileSync(file(e), edited);
      runs[e].push(ENGINES[e].check());
    }
    const bytes = (p) => statSync(p).size;
    const src = join(dir('node'), 'src');
    const scripts = readdirSync(src).reduce((sum, f) => sum + bytes(join(src, f)), 0);
    for (const e of NAMES.filter((e) => ENGINES[e].build)) {
      const file = ENGINES[e].cmd[0];
      R[e].sizeBytes = { total: bytes(file) };
      if (!FIVE) continue;
      cpSync(file, `${file}.stripped`);
      const strip = spawnSync('strip', [`${file}.stripped`], { encoding: 'utf8' });
      R[e].sizeBytes.stripped = strip.status === 0 ? bytes(`${file}.stripped`) : null;
      if (strip.status !== 0) R[e].sizeBytes.stripError = strip.stderr.trim().replace(/\/\S*\/(?=[^/\s]+$)/, ''); // no local temp path
      R[e].links = out('otool', '-L', file).split('\n').slice(1).map((l) => l.trim().split(' ')[0]);
    }
    R.node.sizeBytes = { total: bytes(process.execPath) + scripts, runtime: bytes(process.execPath), scripts };
    for (const e of NAMES) {
      R[e].linesOfCode = linesOfCode(e);
      if (ENGINES[e].check) {
        writeFileSync(file(e), markers[e]);
        R[e].oneLineCheckMs = summary(runs[e].map((r) => r.ms));
        if (FIVE) R[e].oneLineCheckCpuMs = summary(runs[e].map((r) => r.cpuMs));
      }
      log(`${e}: one-line check ${R[e].oneLineCheckMs?.median.toFixed(0) ?? 'n/a'} ms, ${R[e].linesOfCode} lines, ${(R[e].sizeBytes.total / 1e6).toFixed(1)} MB`);
    }
  },

  /** One-line edit, then everything up to a new runnable binary. The first round of each is thrown away. */
  async edit() {
    if (!FIVE) throw new Error('edit needs --5way');
    const jobs = NAMES.flatMap((e) => Object.entries(ENGINES[e].edits ?? {}).map(([name, job]) => {
      const target = job.hub ? ENGINES[e].hub : ENGINES[e], file = join(dir(e), target.marker);
      return { e, name, job, target, file, original: readFileSync(file, 'utf8'), runs: [] };
    }));
    if (!existsSync(bloodCache('check'))) ENGINES.blood.prepare('check');
    for (let i = -1; i < N.edit; i++) for (const j of rotate(jobs, i + 1)) {
      const edited = j.target.edit(j.original, 201 + i);
      if (edited === j.original) throw new Error(`${j.e}: marker not found`);
      await sleep(j.job.settle ?? 0);
      await calm();
      writeFileSync(j.file, edited);
      const r = j.job.run();
      j.job.prove?.(201 + i);
      if (i >= 0) j.runs.push(r);
      log(`${i < 0 ? 'warm-up ' : ''}${j.e} ${j.name}: ${r.ms.toFixed(0)} ms, CPU ${r.cpuMs.toFixed(0)} ms`);
    }
    for (const j of jobs) {
      writeFileSync(j.file, j.original);
      Object.assign(R[j.e], { [`${j.name}Ms`]: summary(j.runs.map((r) => r.ms)), [`${j.name}CpuMs`]: summary(j.runs.map((r) => r.cpuMs)), [`${j.name}Load`]: j.runs.map((r) => r.load) });
    }
  },

  /** 200 clients stop reading, the bridge streams 40,000 lines to each, then they read again. */
  async slow() {
    if (!FIVE) throw new Error('slow needs --5way');
    for (const e of NAMES) R[e].slowRuns = [];
    for (let i = 0; i < N.slow; i++) for (const e of rotate(NAMES, i)) {
      await calm();
      const r = await slowClients(e);
      R[e].slowRuns.push(r);
      log(`slow clients ${e}: peak footprint ${r.peakFootprintMB.toFixed(0)} MB, peak RSS ${r.peakRssMB.toFixed(0)} MB, ${r.complete}/${SLOW_CLIENTS} got everything, ${r.dropped} dropped, /health max ${r.healthMaxMs.toFixed(0)} ms, exit ${r.exit}`);
    }
    for (const e of NAMES) {
      const pick = (f) => summary(R[e].slowRuns.map(f));
      Object.assign(R[e], { slowPeakFootprintMB: pick((r) => r.peakFootprintMB), slowPeakRssMB: pick((r) => r.peakRssMB), slowAfterFootprintMB: pick((r) => r.after.footprintMB), slowComplete: pick((r) => r.complete), slowDropped: pick((r) => r.dropped), slowHealthMaxMs: pick((r) => r.healthMaxMs) });
    }
  },

  async contract() {
    for (const e of NAMES) {
      R[e].smoke = await smoke(e);
      log(`contract ${e}: ${R[e].smoke.passed}/${R[e].smoke.total}`);
    }
    results.sameJsonShapes = NAMES.every((e) => isSameShape(R[e].smoke.shapes, R[NAMES.at(-1)].smoke.shapes, e));
    if (NAMES.some((e) => R[e].smoke.passed !== R[e].smoke.total) || !results.sameJsonShapes) throw new Error('contract test failed');
  },

  async speed() {
    for (const e of NAMES) if (!QUICK && R[e].smoke?.passed !== R[e].smoke?.total) throw new Error('run the contract stage first');
    // One launch each is thrown away: macOS scans a new binary the first time it runs.
    const cold = Object.fromEntries(NAMES.map((e) => [e, []]));
    for (let i = -1; i < N.cold; i++) for (const e of rotate(NAMES, i + 1)) {
      await calm();
      const { child, ms } = await launch(e, freshDb());
      await stop(child);
      if (i >= 0) cold[e].push(ms);
    }
    for (const e of NAMES) {
      R[e].coldStartMs = summary(cold[e]);
      R[e].passes = [];
      log(`cold start ${e}: ${R[e].coldStartMs.median.toFixed(1)} ms`);
    }
    const idle = await startCeiling();
    const gates = [];
    let waited = 0;
    for (let i = 0; i < N.passes; i++) for (const e of rotate(NAMES, i)) {
      await calm();
      let perSec = await idle.probe();
      const t = performance.now();
      while (perSec < QUIET_REQ_PER_SEC && waited + performance.now() - t < GATE_BUDGET_MS) { await sleep(250); perSec = await idle.probe(); }
      waited += performance.now() - t;
      gates.push(perSec);
      const r = await pass(e);
      r.gatePerSec = perSec;
      R[e].passes.push(r);
      log(`pass ${i + 1} ${e}: ${r.read.perSec.toFixed(0)} reads/s, ${r.write.perSec.toFixed(0)} writes/s, ping ${r.ping.p50.toFixed(3)} ms, exec ${r.exec.medianMs.toFixed(1)} ms, idle ${r.idle.rssMB.toFixed(1)}/${r.idle.footprintMB.toFixed(1)} MB, active ${r.active.rssMB.toFixed(1)}/${r.active.footprintMB.toFixed(1)} MB`);
    }
    for (const e of NAMES) {
      const pick = (f) => summary(R[e].passes.map(f));
      Object.assign(R[e], {
        idleRssMB: pick((p) => p.idle.rssMB), idleFootprintMB: pick((p) => p.idle.footprintMB),
        activeRssMB: pick((p) => p.active.rssMB), activeFootprintMB: pick((p) => p.active.footprintMB),
        readPerSec: pick((p) => p.read.perSec), readP50: pick((p) => p.read.p50), readP95: pick((p) => p.read.p95), readP99: pick((p) => p.read.p99),
        writePerSec: pick((p) => p.write.perSec), writeP50: pick((p) => p.write.p50), writeP99: pick((p) => p.write.p99),
        allDeliveredMs: pick((p) => p.write.allDeliveredMs), deliveredPerSec: pick((p) => (WRITES * SUBSCRIBERS / p.write.allDeliveredMs) * 1000),
        pingP50: pick((p) => p.ping.p50), pingP99: pick((p) => p.ping.p99), execMs: pick((p) => p.exec.medianMs),
        ...(FIVE ? { fanoutP50: pick((p) => p.fanout.p50), fanoutP99: pick((p) => p.fanout.p99) } : {}),
        broadcastDeliveries: R[e].passes.reduce((sum, p) => sum + p.write.delivery.deliveries, 0),
      });
    }
    idle.stop();
    results.loadClientCeilingPerSec = summary(gates);
    results.gate = { quietReqPerSec: QUIET_REQ_PER_SEC, waitedMs: waited, busyPasses: gates.filter((g) => g < QUIET_REQ_PER_SEC).length };
    log(`load client ceiling: ${results.loadClientCeilingPerSec.median.toFixed(0)} req/s`);
  },

  /** Context only: the real bridge does far more than the contract, so it is never ranked here. */
  async production() {
    const source = process.env.PROD_BRIDGE, app = '/Applications/Herdr Pocket.app/Contents/Resources';
    const files = readdirSync(source, { recursive: true }).filter((f) => f.endsWith('.mjs') && !f.startsWith('test/'));
    const text = files.map((f) => readFileSync(join(source, f), 'utf8'));
    const pid = Number(out('pgrep', '-f', `${app}/bridge/server.mjs`).split('\n')[0]);
    const samples = [];
    for (let i = 0; i < 5; i++) { samples.push(memory(pid)); await sleep(1000); }
    results.production = {
      label: 'Full production Node bridge', files: files.length, lines: text.reduce((n, t) => n + t.split('\n').length - 1, 0),
      sourceBytes: text.reduce((n, t) => n + Buffer.byteLength(t), 0), nodeBinaryBytes: statSync(join(app, 'node')).size,
      shellNodeBinaryBytes: statSync(process.execPath).size, uptime: out('ps', '-o', 'etime=', '-p', String(pid)),
      rssMB: summary(samples.map((s) => s.rssMB)), footprintMB: summary(samples.map((s) => s.footprintMB)),
    };
    log(JSON.stringify(results.production));
  },
};

function isSameShape(a, b, engine) {
  const different = Object.keys(b).filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]));
  for (const k of different) log(`${engine} differs from node in "${k}": ${JSON.stringify(a[k])} vs ${JSON.stringify(b[k])}`);
  return different.length === 0;
}

if (!STAGES[STAGE]) throw new Error(`usage: node run.mjs ${Object.keys(STAGES).join('|')}|clean [--quick]`);
await STAGES[STAGE]();
stage.finishedAt = new Date().toISOString();
stage.loadAverageAtEnd = loadavg();
if (FIVE) Object.assign(stage, { idleWaitedMs: idleWaited, stepsNotCalm: idleLog.filter((x) => !x.calm).length, medianLoadAtSteps: idleLog.length ? median(idleLog.map((x) => x.load)) : null, idleLog });
(results.stages ??= {})[STAGE] = stage;
if (!QUICK && !ONLY) writeFileSync(FILE, JSON.stringify(results, null, 2) + '\n');
