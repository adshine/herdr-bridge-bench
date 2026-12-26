// Live contract check against a running blood-bridge binary. Node 22+, no dependencies.
// usage: node verify/live.mjs ./blood-bridge [clients]
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import net from "node:net";
import crypto from "node:crypto";

const bin = process.argv[2], N = Number(process.argv[3] ?? 60);
const token = "live-check-token", port = 20000 + (process.pid % 20000);
const dir = mkdtempSync(join(tmpdir(), "blood-bridge-")), db = join(dir, "t.sqlite");
const base = `http://127.0.0.1:${port}`;
let failed = 0, passed = 0, child;
const ok = (c, name, extra = "") => { c ? passed++ : failed++; console.log(`${c ? "PASS" : "FAIL"} ${name}${c ? "" : " " + extra}`); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const J = v => JSON.stringify(v);

async function start() {
  const t0 = performance.now();
  child = spawn(bin, ["--port", String(port), "--db", db, "--token", token], { stdio: ["ignore", "ignore", "inherit"] });
  for (let i = 0; i < 400; i++) {
    try { if ((await fetch(base + "/health")).ok) return performance.now() - t0; } catch {}
    await sleep(5);
  }
  throw new Error("server did not start");
}
const stop = sig => new Promise(r => { child.once("exit", (c, s) => r(c ?? s)); child.kill(sig); });
async function api(method, path, body, auth = `Bearer ${token}`) {
  const r = await fetch(base + path, { method, headers: { ...(auth && { authorization: auth }), "content-type": "application/json" }, body: body === undefined ? undefined : typeof body === "string" ? body : J(body) });
  const text = await r.text(); let json; try { json = JSON.parse(text); } catch {}
  return { s: r.status, j: json, text };
}
const wsOpen = () => new Promise((res, rej) => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`);
  ws.log = []; ws.waiters = []; ws.chunks = 0;
  ws.onmessage = e => { if (ws.countOnly && e.data.startsWith('{"type":"exec_chunk"')) ws.chunks++; else ws.log.push(JSON.parse(e.data)); ws.waiters = ws.waiters.filter(w => !w()); };
  ws.onopen = () => res(ws); ws.onerror = () => rej(new Error("ws failed"));
});
const until = (ws, pred, ms = 10000) => new Promise((res, rej) => {
  const t = setTimeout(() => rej(new Error("ws wait timed out, got " + ws.log.length)), ms);
  const check = () => { const hit = pred(ws.log); if (hit) { clearTimeout(t); res(hit); } return hit; };
  if (!check()) ws.waiters.push(check);
});
// Raw handshake, returns { status, sock, rest }
const raw = (path, headers = {}) => new Promise((res, rej) => {
  const s = net.connect(port, "127.0.0.1"); let buf = Buffer.alloc(0);
  const h = { Host: "x", Upgrade: "websocket", Connection: "Upgrade", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": crypto.randomBytes(16).toString("base64"), ...headers };
  s.write(`GET ${path} HTTP/1.1\r\n${Object.entries(h).filter(([, v]) => v != null).map(([k, v]) => `${k}: ${v}`).join("\r\n")}\r\n\r\n`);
  s.setTimeout(5000, () => rej(new Error("raw timeout"))); s.on("error", rej);
  s.on("data", function on(d) { buf = Buffer.concat([buf, d]); const i = buf.indexOf("\r\n\r\n"); if (i >= 0) { s.off("data", on); res({ status: +buf.toString("latin1").split(" ")[1], sock: s, rest: buf.subarray(i + 4) }); } });
});
const frame = (op, payload, { fin = true, mask = true } = {}) => {
  const p = Buffer.from(payload), key = crypto.randomBytes(4), len = p.length < 126 ? Buffer.from([p.length | (mask ? 128 : 0)]) : Buffer.from([126 | (mask ? 128 : 0), p.length >> 8, p.length & 255]);
  return Buffer.concat([Buffer.from([(fin ? 128 : 0) | op]), len, ...(mask ? [key, p.map((b, i) => b ^ key[i & 3])] : [p])]);
};
const read = (s, n = 1) => new Promise((res, rej) => { let b = Buffer.alloc(0); const t = setTimeout(() => rej(new Error("no frame")), 5000); const on = d => { b = Buffer.concat([b, d]); if (b.length >= n) { clearTimeout(t); s.off("data", on); res(b); } }; s.on("data", on); });

try {
  console.log(`start to first /health: ${(await start()).toFixed(0)} ms`);
  const health = await api("GET", "/health", undefined, null);
  ok(health.s === 200 && health.j.ok && health.j.engine === "blood" && Number.isInteger(health.j.uptime_ms), "GET /health without auth", health.text);

  for (const [m, p] of [["GET", "/v1/panes"], ["POST", "/v1/panes"], ["POST", "/v1/panes/a/rename"], ["POST", "/v1/panes/a/messages"], ["GET", "/v1/panes/a/messages"], ["POST", "/v1/exec"]])
    for (const a of [null, "Bearer wrong", "Basic " + token]) { const r = await api(m, p, m === "POST" ? {} : undefined, a); ok(r.s === 401 && r.j?.ok === false, `401 ${m} ${p} (${a ?? "no header"})`, r.s + r.text); }

  ok((await raw("/ws")).status === 401, "401 /ws without token");
  ok((await raw("/ws?token=wrong")).status === 401, "401 /ws wrong token");
  ok((await raw(`/ws?token=${token}`, { Upgrade: null, Connection: "close" })).status === 426, "426 /ws without upgrade");

  const clients = await Promise.all(Array.from({ length: N }, wsOpen));
  ok(clients.length === N, `${N} WebSockets open at once`);

  const title = 'Tab "one" \\ é 🩸\n<x>';
  const c = await api("POST", "/v1/panes", { id: "p1", workspace_id: "w1", title, cwd: "/tmp" });
  ok(c.s === 201 && c.j.pane.id === "p1" && c.j.pane.title === title && c.j.pane.status === "idle" && Number.isInteger(c.j.pane.updated_at), "POST /v1/panes 201", c.text);
  ok((await api("POST", "/v1/panes", { id: "p1", workspace_id: "w1", title, cwd: "/" })).s === 409, "duplicate pane 409");
  ok((await api("POST", "/v1/panes", "{nope")).s === 400, "bad JSON 400");
  await api("POST", "/v1/panes", { id: "p 2/é", workspace_id: "w1", title: "two", cwd: "/" });
  await sleep(3);
  const rn = await api("POST", "/v1/panes/p1/rename", { title: "renamed" });
  ok(rn.s === 200 && rn.j.paneId === "p1" && rn.j.title === "renamed", "rename 200", rn.text);
  ok((await api("POST", "/v1/panes/none/rename", { title: "x" })).s === 404, "rename missing 404");
  ok((await api("POST", `/v1/panes/${encodeURIComponent("p 2/é")}/messages`, { role: "user", body: "enc" })).s === 201, "percent-encoded pane id");
  const list = await api("GET", "/v1/panes");
  ok(list.s === 200 && list.j.panes.map(p => p.id).join() === "p1,p 2/é", "panes ordered by updated_at DESC", list.text);

  const ids = [];
  for (let i = 0; i < 60; i++) ids.push((await api("POST", "/v1/panes/p1/messages", { role: i % 2 ? "agent" : "user", body: `m${i} '; DROP TABLE panes;--` })).j.messageId);
  ok(ids.every((v, i) => Number.isInteger(v) && (!i || v > ids[i - 1])), "60 messages 201 with rising ids");
  ok((await api("POST", "/v1/panes/none/messages", { role: "user", body: "x" })).s === 404, "message to missing pane 404");
  ok((await api("POST", "/v1/panes/p1/messages", { role: "root", body: "x" })).s === 400, "bad role 400");
  const m50 = await api("GET", "/v1/panes/p1/messages"), m5 = await api("GET", "/v1/panes/p1/messages?limit=5");
  ok(m50.j.messages.length === 50 && m50.j.messages.at(-1).id === ids.at(-1), "default limit 50, newest kept");
  ok(m5.j.messages.map(m => m.id).join() === ids.slice(-5).join(), "limit=5 returns latest five");

  const ex = await api("POST", "/v1/exec", { cmd: "seq", args: ["1", "200"] });
  ok(ex.s === 200 && ex.j.lines === 200 && ex.j.bytes === 692, "exec seq 1 200", ex.text);
  const ec = await api("POST", "/v1/exec", { cmd: "echo", args: ["$(id)", "`x`"] });
  ok(ec.s === 200 && ec.j.lines === 1 && ec.j.bytes === 10, "exec echo is not a shell", ec.text);
  for (const b of [{ cmd: "sh", args: ["-c", "id"] }, { cmd: "/bin/echo" }, { cmd: "seq", args: ["1", "99999999"] }, { cmd: "seq", args: ["-f", "1"] }, { cmd: "seq", args: ["1", "0", "5"] }]) ok((await api("POST", "/v1/exec", b)).s === 400, `exec refuses ${J(b)}`);

  const all = await Promise.all(clients.map(ws => until(ws, l => l.filter(e => e.type === "exec_chunk").length >= 201 && l)));
  const shape = l => J(l);
  ok(all.every(l => shape(l) === shape(all[0])), `all ${N} clients saw the same ${all[0].length} events in the same order`);
  const count = t => all[0].filter(e => e.type === t).length;
  ok(count("pane_created") === 2 && count("pane_renamed") === 1 && count("pane_message") === 61 && count("exec_chunk") === 201, "event counts by type");
  ok(all[0].filter(e => e.type === "exec_chunk").slice(0, 200).every((e, i) => e.line === String(i + 1) && e.seq === i), "exec chunks ordered");

  const rtt = [];
  await Promise.all(clients.map(async (ws, i) => { for (let k = 0; k < 20; k++) { const ts = i * 1000 + k + 0.5, t = performance.now(); ws.send(J({ type: "ping", ts })); await until(ws, l => l.some(e => e.type === "pong" && e.ts === ts)); rtt.push(performance.now() - t); } }));
  rtt.sort((a, b) => a - b); ok(rtt.length === N * 20, "JSON ping/pong on every client"); console.log(`ping rtt with ${N} clients: p50 ${rtt[rtt.length >> 1].toFixed(2)} ms, p99 ${rtt[Math.floor(rtt.length * .99)].toFixed(2)} ms`);

  // Protocol edges on raw sockets.
  const a = await raw(`/ws?token=${token}`); ok(a.status === 101, "raw handshake 101");
  a.sock.write(frame(9, "hi")); ok((await read(a.sock, 4)).equals(Buffer.from([0x8a, 2, 104, 105])), "control ping answered with pong");
  const ping = J({ type: "ping", ts: 7 });
  a.sock.write(frame(1, ping.slice(0, 9), { fin: false })); await sleep(20); a.sock.write(frame(0, ping.slice(9)));
  ok((await read(a.sock, 10)).subarray(2).toString() === J({ type: "pong", ts: 7 }), "fragmented message reassembled");
  a.sock.write(frame(8, Buffer.from([3, 232]))); ok((await read(a.sock, 4)).equals(Buffer.from([0x88, 2, 3, 232])), "close handshake echoed");
  const u = await raw(`/ws?token=${token}`); u.sock.write(frame(1, "x", { mask: false })); ok((await read(u.sock, 4)).readUInt16BE(2) === 1002, "unmasked frame closes 1002");
  const g = await raw(`/ws?token=${token}`); g.sock.destroy(); await sleep(20);
  ok((await api("GET", "/health", undefined, null)).s === 200, "server survives an abrupt disconnect");

  // Exec under load does not block other requests.
  clients.forEach(ws => ws.countOnly = true);
  const heavy = Array.from({ length: 4 }, () => api("POST", "/v1/exec", { cmd: "seq", args: ["1", "10000"] })), t1 = performance.now();
  await api("GET", "/health", undefined, null); console.log(`/health while 4 execs run: ${(performance.now() - t1).toFixed(1)} ms`);
  ok((await Promise.all(heavy)).every(r => r.s === 200 && r.j.lines === 10000), "4 parallel execs of 10000 lines");
  await Promise.all(clients.map(ws => until(ws, () => ws.chunks >= 40000, 40000))); ok(clients.every(ws => ws.chunks === 40000), `40000 chunks reached each of ${N} clients`, clients.map(w => w.chunks).join()); console.log(`${N * 40000} chunk deliveries in ${(performance.now() - t1).toFixed(0)} ms`);
  console.log("rss MB:", (Number(execFileSync("ps", ["-o", "rss=", "-p", String(child.pid)])) / 1024).toFixed(1));

  const before = [(await api("GET", "/v1/panes")).text, (await api("GET", "/v1/panes/p1/messages?limit=1000")).text];
  const mode = execFileSync("sqlite3", ["-readonly", db, "pragma journal_mode"]).toString().trim(); ok(mode === "wal", "real sqlite3 reads the live file, journal_mode wal", mode);
  const closed = clients.map(ws => new Promise(r => ws.onclose = e => r(e.code)));
  const code = await stop("SIGTERM"); ok(code === 0, "SIGTERM exits 0", String(code));
  ok((await Promise.all(closed)).every(c => c === 1001), "clients closed with 1001 on shutdown");
  await start();
  ok((await api("GET", "/v1/panes")).text === before[0] && (await api("GET", "/v1/panes/p1/messages?limit=1000")).text === before[1], "identical data after SIGTERM restart");
  const last = (await api("POST", "/v1/panes/p1/messages", { role: "agent", body: "before kill" })).j.messageId;
  await stop("SIGKILL"); await start();
  ok((await api("GET", "/v1/panes/p1/messages?limit=1")).j.messages[0].id === last, "last write survives SIGKILL");
  await stop("SIGTERM");
  ok(execFileSync("sqlite3", [db, "pragma integrity_check"]).toString().trim() === "ok", "sqlite3 integrity_check ok");
} catch (e) { failed++; console.log("FAIL aborted:", e.stack); }
finally { if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); rmSync(dir, { recursive: true, force: true }); }
console.log(`${passed} passed, ${failed} failed`); process.exit(failed ? 1 : 0);
