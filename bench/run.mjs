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
 * Engines run one at a time, each fully stopped before the next. The order rotates every pass so
 * background load on the Mac is shared between them instead of landing on one engine.
 */
import { execFileSync, fork, spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { loadavg, tmpdir, totalmem } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HttpConn, load, openWs, openWsOrThrow, percentiles, request, sleep } from './lib/net.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const WORK = join(tmpdir(), 'bridge-bench');
const BLOOD = join(process.env.HOME, '.blood/bin/blood');
const QUICK = process.argv.includes('--quick');
const PORT = Number(process.env.PORT ?? 18790);
const STAGE = process.argv[2];
const ONLY = process.env.ENGINE;
const N = QUICK
  ? { passes: 1, cold: 2, clean: 1, check: 2 }
  : { passes: 15, cold: 10, clean: 3, check: 5 };
const READS = 2000, WRITES = 500, CONCURRENCY = 16, SUBSCRIBERS = 60, PINGS = 500, EXECS = 20, PANES = 50, WARMUP = 500;

const median = (xs) => { const s = xs.toSorted((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const summary = (runs) => ({ median: median(runs), min: Math.min(...runs), max: Math.max(...runs), runs });
const out = (cmd, ...args) => execFileSync(cmd, args, { encoding: 'utf8' }).trim();
const log = (...a) => console.log(new Date().toTimeString().slice(0, 8), `[load ${loadavg()[0].toFixed(1)}]`, ...a);
const rotate = (xs, n) => xs.map((_, i) => xs[(i + n) % xs.length]);

if (STAGE === 'clean') { rmSync(WORK, { recursive: true, force: true }); process.exit(0); }
mkdirSync(WORK, { recursive: true });
// Builds and one-line edits happen on copies, so the bridge folders are never touched.
if (STAGE === 'build' || !existsSync(join(WORK, 'node-bridge'))) for (const name of ['node-bridge', 'rust-bridge', 'blood-bridge']) {
  rmSync(join(WORK, name), { recursive: true, force: true });
  cpSync(join(ROOT, name), join(WORK, name), { recursive: true, filter: (p) => !/\/(target|build|\.blood|\.git)$/.test(p) });
}
const dir = (e) => join(WORK, `${e}-bridge`);
const cargoTarget = (n) => join(WORK, `cargo-target-${n}`);
const bloodCache = (n) => join(WORK, `blood-cache-${n}`);

function timed(cmd, args, cwd, env = {}) {
  const t = performance.now();
  const r = spawnSync(cmd, args, { cwd, env: { ...process.env, ...env }, encoding: 'utf8' });
  const ms = performance.now() - t;
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed:\n${r.stdout}${r.stderr}`);
  return ms;
}

const ENGINES = {
  rust: {
    prepare: (n) => rmSync(cargoTarget(n), { recursive: true, force: true }),
    build: (n) => timed('cargo', ['build', '--release', '--locked', '--offline'], dir('rust'), { CARGO_TARGET_DIR: cargoTarget(n) }),
    check: () => timed('cargo', ['check', '--locked', '--offline'], dir('rust'), { CARGO_TARGET_DIR: cargoTarget('check') }),
    marker: 'src/bench.rs', edit: (s, n) => s.replace(/^ {4}\d+ \/\/ BENCH_MARKER/m, `    ${n} // BENCH_MARKER`),
    cmd: [process.env.RUST_BIN ?? join(cargoTarget(0), 'release/rust-bridge')],
  },
  blood: {
    // Dependency source is fetched before timing, as cargo's crates already are.
    prepare: (n) => { rmSync(bloodCache(n), { recursive: true, force: true }); timed(BLOOD, ['pkg', 'fetch'], dir('blood'), { BLOOD_CACHE_DIR: bloodCache(n) }); },
    build: (n) => timed(BLOOD, ['build', 'bridge.main', '-o', join(WORK, `blood-bin-${n}`)], dir('blood'), { BLOOD_CACHE_DIR: bloodCache(n) }),
    check: () => timed(BLOOD, ['check'], dir('blood'), { BLOOD_CACHE_DIR: bloodCache('check') }),
    marker: 'src/marker.blood', edit: (s, n) => s.replace(/-> i64 \{ \d+ \}/, `-> i64 { ${n} }`),
    cmd: [process.env.BLOOD_BIN ?? join(WORK, 'blood-bin-0')],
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
  const start = performance.timeOrigin + performance.now();
  r.write = await load(PORT, WRITES, CONCURRENCY, write, 201);
  r.write.allDeliveredMs = (await writesDelivered()).done - start;
  const { events, ...delivery } = await report();
  const ids = events.map((e) => e.message.id);
  r.write.delivery = { ...delivery, expected: WRITES * SUBSCRIBERS, uniqueIds: new Set(ids).size, inCommitOrder: ids.every((v, i) => !i || v > ids[i - 1]) };
  const d = r.write.delivery;
  if (d.deliveries !== d.expected || !d.identicalOrder || !d.inCommitOrder || d.uniqueIds !== WRITES || d.stillOpen !== SUBSCRIBERS) throw new Error(`bad delivery: ${JSON.stringify(d)}`);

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
const GATE_BUDGET_MS = 40_000;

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

const FILE = join(HERE, 'results.json');
const results = existsSync(FILE) ? JSON.parse(readFileSync(FILE, 'utf8')) : {};
results.hardware = {
  chip: out('sysctl', '-n', 'machdep.cpu.brand_string'), cores: Number(out('sysctl', '-n', 'hw.ncpu')), ramGB: totalmem() / 2 ** 30,
  macOS: `${out('sw_vers', '-productVersion')} (${out('sw_vers', '-buildVersion')})`,
  node: process.version, rustc: out('rustc', '--version'), blood: out(BLOOD, '--version'),
};
results.config = { ...N, READS, WRITES, CONCURRENCY, SUBSCRIBERS, PINGS, EXECS, PANES, WARMUP };
results.engines ??= {};
const R = results.engines;
for (const e of NAMES) R[e] ??= {};
const stage = { startedAt: new Date().toISOString(), power: out('pmset', '-g', 'batt').split('\n')[0], loadAverageAtStart: loadavg() };

const STAGES = {
  build() {
    const runs = { rust: [], blood: [] };
    for (let i = 0; i < N.clean; i++) for (const e of rotate(['rust', 'blood'], i)) {
      ENGINES[e].prepare(i);
      runs[e].push(ENGINES[e].build(i) / 1000);
      log(`clean release build ${e}: ${runs[e].at(-1).toFixed(1)} s`);
    }
    for (const e of ['rust', 'blood']) R[e].cleanBuildS = summary(runs[e]);
    R.node.cleanBuildS = null;
  },

  check() {
    const runs = Object.fromEntries(NAMES.map((e) => [e, []]));
    const file = (e) => join(dir(e), ENGINES[e].marker);
    const markers = Object.fromEntries(NAMES.map((e) => [e, readFileSync(file(e), 'utf8')]));
    if (!existsSync(bloodCache('check'))) ENGINES.blood.prepare('check');
    for (const e of NAMES) ENGINES[e].check();
    for (let i = 0; i < N.check; i++) for (const e of rotate(NAMES, i)) {
      const edited = ENGINES[e].edit(markers[e], 100 + i);
      if (edited === markers[e]) throw new Error(`${e}: marker not found`);
      writeFileSync(file(e), edited);
      runs[e].push(ENGINES[e].check());
    }
    const bytes = (p) => statSync(p).size;
    const src = join(dir('node'), 'src');
    const scripts = readdirSync(src).reduce((sum, f) => sum + bytes(join(src, f)), 0);
    R.rust.sizeBytes = { total: bytes(ENGINES.rust.cmd[0]) };
    R.blood.sizeBytes = { total: bytes(ENGINES.blood.cmd[0]) };
    R.node.sizeBytes = { total: bytes(process.execPath) + scripts, runtime: bytes(process.execPath), scripts };
    for (const e of NAMES) {
      writeFileSync(file(e), markers[e]);
      R[e].oneLineCheckMs = summary(runs[e]);
      R[e].linesOfCode = linesOfCode(e);
      log(`${e}: one-line check ${R[e].oneLineCheckMs.median.toFixed(0)} ms, ${R[e].linesOfCode} lines, ${(R[e].sizeBytes.total / 1e6).toFixed(1)} MB`);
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
    for (const e of ['rust', 'node', 'blood']) if (!QUICK && R[e].smoke?.passed !== R[e].smoke?.total) throw new Error('run the contract stage first');
    // One launch each is thrown away: macOS scans a new binary the first time it runs.
    const cold = Object.fromEntries(NAMES.map((e) => [e, []]));
    for (let i = -1; i < N.cold; i++) for (const e of rotate(NAMES, i + 1)) {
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
(results.stages ??= {})[STAGE] = stage;
if (!QUICK && !ONLY) writeFileSync(FILE, JSON.stringify(results, null, 2) + '\n');
