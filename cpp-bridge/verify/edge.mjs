/**
 * Cases the contract does not cover: split and joined requests, broken input, WebSocket framing,
 * slow readers, overlapping commands, half-closed sockets and shutdown.
 *
 *   node verify/edge.mjs build/bridge-clang [port]
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TOKEN, openWs, request, sleep } from '../../bench/lib/net.mjs';

const [binary, port = '18891'] = process.argv.slice(2);
const dir = mkdtempSync(join(tmpdir(), 'cpp-edge-'));
let stderr = '';
const start = async () => {
  const child = spawn(binary, ['--port', port, '--db', join(dir, 'b.sqlite')], { stdio: ['ignore', 'pipe', 'pipe'] });
  child.stderr.on('data', (d) => { stderr += d; });
  child.done = new Promise((r) => child.once('exit', (code, signal) => r(code ?? signal)));
  await Promise.race([new Promise((r) => child.stdout.once('data', r)), child.done.then((c) => { throw new Error(`exited ${c}: ${stderr}`); })]);
  return child;
};
let child = await start();
process.on('exit', () => child.kill('SIGKILL'));

let failed = 0, passed = 0;
const ok = (name, pass, detail = '') => { pass ? passed++ : failed++; console.log(pass ? '  ok  ' : '  FAIL', name, pass ? '' : detail); };

/** Sends the chunks with a pause between them and collects bytes until `until` matches or the end. */
function raw(chunks, { until = null, half = false, ms = 5000 } = {}) {
  return new Promise((resolve) => {
    const s = net.connect({ port: Number(port), host: '127.0.0.1', allowHalfOpen: half, noDelay: true });
    let got = Buffer.alloc(0), ended = false;
    const finish = () => { clearTimeout(timer); s.destroy(); resolve({ text: got.toString('latin1'), bytes: got, ended }); };
    const timer = setTimeout(finish, ms);
    s.on('data', (d) => { got = Buffer.concat([got, d]); if (until?.(got)) finish(); });
    s.on('end', () => { ended = true; finish(); });
    s.on('error', finish);
    s.on('connect', async () => { for (const c of chunks) { s.write(c); await sleep(10); } if (half) s.end(); });
  });
}
const count = (text, word) => text.split(word).length - 1;
const responses = (n) => (b) => count(b.toString('latin1'), 'HTTP/1.1 ') >= n && b.at(-1) === 125;
const status = (r) => Number(r.text.slice(9, 12));
const call = async (...args) => { const r = await raw([request(...args)], { until: responses(1) }); return { status: status(r), json: JSON.parse(r.bytes.subarray(r.bytes.indexOf('\r\n\r\n') + 4).toString()) }; };
const post = (path, body) => call('POST', path, body);
const auth = `Authorization: Bearer ${TOKEN}\r\n`;

// HTTP
const pane = request('POST', '/v1/panes', { id: 'a/b ü', workspace_id: 'w', title: 't', cwd: '/' });
ok('a request sent one byte at a time', status(await raw([...pane].map((b) => Buffer.from([b])), { until: responses(1), ms: 20000 })) === 201);
const five = await raw([Buffer.concat(Array(5).fill(request('GET', '/v1/panes')))], { until: responses(5) });
ok('five pipelined requests get five answers', count(five.text, 'HTTP/1.1 200') === 5);
const mixed = await raw([Buffer.concat([request('POST', '/v1/exec', { cmd: 'seq', args: ['3'] }), request('GET', '/health')])], { until: responses(2) });
ok('a request behind a command is answered after it', mixed.text.indexOf('"lines":3') > 0 && mixed.text.indexOf('"lines":3') < mixed.text.indexOf('uptime_ms'), mixed.text);
ok('encoded pane id', (await post('/v1/panes/a%2Fb%20%C3%BC/rename', { title: '' })).json.paneId === 'a/b ü');
ok('broken escape in pane id is 400', (await post('/v1/panes/%zz/rename', { title: 'x' })).status === 400);
for (const [name, body] of [['not JSON', '{'], ['trailing text', '{} x'], ['an array', '[]'], ['a bad escape', '{"title":"\\x"}'], ['a lone surrogate', '{"title":"\\ud800"}'],
  ['a raw newline in a string', '{"title":"\n"}'], ['invalid UTF-8', Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d])], ['deep nesting', '['.repeat(100000)], ['a wrong type', '{"title":1}'], ['nothing', '']]) {
  const bytes = Buffer.from(body);
  const r = await raw([`POST /v1/panes/x/rename HTTP/1.1\r\n${auth}Content-Length: ${bytes.length}\r\n\r\n`, bytes], { until: responses(1) });
  ok(`body with ${name} is 400`, status(r) === 400, r.text);
}
const escaped = await raw([`POST /v1/panes HTTP/1.1\r\n${auth}Content-Length: 90\r\n\r\n` + '{"id":"\\u00fc\\u20ac\\ud83e\\ude78","workspace_id":"w","title":"\\u0001\\/","cwd":"/"}'.padEnd(90)], { until: responses(1) });
ok('escapes for 2, 3 and 4 byte characters', escaped.bytes.includes(Buffer.from('"id":"ü€🩸","workspace_id":"w","title":"\\u0001/"')), escaped.bytes.toString());
ok('body over 2 MB is 413 and closes', await raw([`POST /v1/panes HTTP/1.1\r\n${auth}Content-Length: 3000000\r\n\r\n`]).then((r) => status(r) === 413 && r.ended));
ok('huge Content-Length is 413', status(await raw([`POST /v1/panes HTTP/1.1\r\n${auth}Content-Length: 99999999999999999999999\r\n\r\n`])) === 413);
ok('two different Content-Length are 400', status(await raw([`POST /v1/panes HTTP/1.1\r\nContent-Length: 1\r\nContent-Length: 2\r\n\r\n`])) === 400);
ok('chunked body is 411 and closes', await raw([`POST /v1/panes HTTP/1.1\r\n${auth}Transfer-Encoding: chunked\r\n\r\n0\r\n\r\n`]).then((r) => status(r) === 411 && r.ended));
ok('endless head is 431', status(await raw([`GET / HTTP/1.1\r\nX: ${'a'.repeat(70000)}`])) === 431);
ok('garbage is 400', status(await raw(['hello\r\n\r\n'])) === 400);
ok('Connection: close is honoured', await raw(['GET /health HTTP/1.1\r\nConnection: close\r\n\r\n']).then((r) => status(r) === 200 && r.ended));
ok('HTTP/1.0 closes', await raw(['GET /health HTTP/1.0\r\n\r\n']).then((r) => status(r) === 200 && r.ended));
ok('a half-closed client still gets its answers', await raw([request('GET', '/health'), request('POST', '/v1/exec', { cmd: 'echo', args: ['hi'] })], { half: true }).then((r) => count(r.text, 'HTTP/1.1 200') === 2 && r.ended));
ok('Expect: 100-continue', (await raw([`POST /v1/panes/none/rename HTTP/1.1\r\n${auth}Expect: 100-continue\r\nContent-Length: 13\r\n\r\n`, '{"title":"x"}'], { until: responses(2) })).text.startsWith('HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 404'));
ok('wrong method is 405, unknown route 404', (await call('DELETE', '/v1/panes')).status === 405 && (await call('GET', '/nope')).status === 404);
const big = 'ü🩸'.repeat(150000);
await post('/v1/panes', { id: 'big', workspace_id: 'w', title: 't', cwd: '/' });
ok('a 900 kB message round trips', (await post('/v1/panes/big/messages', { role: 'user', body: big })).status === 201 && (await call('GET', '/v1/panes/big/messages')).json.messages[0].body === big);
for (const [limit, want] of [['0', 200], ['99999999999999999999999', 200], ['-1', 400], ['x', 400], ['', 400]]) ok(`limit=${limit} is ${want}`, (await call('GET', `/v1/panes/big/messages?limit=${limit}`)).status === want);

// Commands
for (const [cmd, args, want] of [['echo', ['a\0b'], 400], ['echo', ['x'.repeat(9000)], 400], ['seq', [], 400], ['seq', ['1', '0', '5'], 400], ['seq', ['1000000'], 400], ['seq', ['1;id'], 400], ['seq', ['+-1'], 400], ['seq', ['-f', '%n', '3'], 400], ['/bin/echo', [], 400], ['seq', ['5', '-1', '1'], 200], ['seq', ['10000'], 200]])
  ok(`${cmd} ${JSON.stringify(args).slice(0, 30)} is ${want}`, (await post('/v1/exec', { cmd, args })).status === want);
const echoed = await post('/v1/exec', { cmd: 'echo', args: ['-n', 'no newline'] });
ok('output without a last newline is one line', echoed.json.lines === 1 && echoed.json.bytes === 10);

const client = async () => { const { ws } = await openWs(Number(port)); ws.log = []; ws.onText = (t) => ws.log.push(t.toString()); return ws; };
const watcher = await client();
const runs = await Promise.all(Array.from({ length: 40 }, () => post('/v1/exec', { cmd: 'seq', args: ['1', '500'] })));
for (let i = 0; i < 400 && watcher.log.length < 20000; i++) await sleep(5);
const byRun = Map.groupBy(watcher.log.map((t) => JSON.parse(t)), (e) => e.execId);
ok('40 overlapping commands, every line in order', runs.every((r) => r.json.lines === 500) && byRun.size === 40 && [...byRun.values()].every((es) => es.length === 500 && es.every((e, i) => e.seq === i && e.line === String(i + 1))));

// WebSocket frames
const upgrade = `GET /ws?token=${TOKEN} HTTP/1.1\r\nHost: x\r\nUpgrade: WebSocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`;
const frame = (op, payload, { fin = true, mask = true, rsv = 0 } = {}) => {
  const p = Buffer.from(payload), key = Buffer.from([1, 2, 3, 4]);
  const len = p.length < 126 ? Buffer.from([p.length]) : Buffer.from([126, p.length >> 8, p.length & 255]);
  if (mask) len[0] |= 128;
  return Buffer.concat([Buffer.from([(fin ? 128 : 0) | rsv | op]), len, ...(mask ? [key, p.map((b, i) => b ^ key[i & 3])] : [p])]);
};
const wsRaw = async (frames, opts = {}) => { const r = await raw([Buffer.concat([Buffer.from(upgrade), ...frames])], { ms: 3000, ...opts }); return { head: r.text, body: r.bytes.subarray(r.bytes.indexOf('\r\n\r\n') + 4), ended: r.ended }; };
const ping = '{"type":"ping","ts":-1.50e3}', bye = frame(8, Buffer.from([3, 232]));
const hs = await wsRaw([frame(1, ping), bye]);
ok('RFC 6455 sample key', hs.head.includes('Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n'));
ok('frames sent with the handshake are answered, close is echoed', hs.body.toString('latin1') === '\x81\x1f{"type":"pong","ts":-1.50e3}'.replace('\x1f', String.fromCharCode(28)) + '\x88\x02\x03\xe8' && hs.ended, hs.body.toString('latin1'));
const parts = await wsRaw([frame(1, ping.slice(0, 5), { fin: false }), frame(9, 'hey'), frame(0, ping.slice(5)), bye]);
ok('a fragmented message with a ping frame inside', parts.body.toString('latin1').startsWith('\x8a\x03hey\x81') && parts.body.includes('"pong"'));
for (const [name, bytes, code] of [['unmasked frame', frame(1, 'x', { mask: false }), 1002], ['reserved bit', frame(1, 'x', { rsv: 64 }), 1002], ['unknown opcode', frame(3, 'x'), 1002], ['stray continuation', frame(0, 'x'), 1002],
  ['long ping', frame(9, 'x'.repeat(126)), 1002], ['invalid UTF-8', frame(1, Buffer.from([255])), 1007], ['128 GB frame', Buffer.from([129, 255, 0, 0, 0, 32, 0, 0, 0, 0, 1, 2, 3, 4]), 1009], ['too many fragments', Buffer.concat([frame(1, 'x'.repeat(40000), { fin: false }), frame(0, 'x'.repeat(40000))]), 1009]]) {
  const r = await wsRaw([bytes]);
  ok(`${name} closes with ${code}`, r.body[0] === 0x88 && r.body.readUInt16BE(2) === code && r.ended, r.body.toString('hex').slice(0, 40));
}
ok('other text is ignored', (await wsRaw([frame(1, 'hi'), frame(1, '{"type":"ping"}'), bye])).body.length === 4);
ok('/ws without an upgrade is 426', (await call('GET', `/ws?token=${TOKEN}`)).status === 426);
ok('percent-encoded token', status(await raw([upgrade.replace('bench-', 'bench%2D')], { until: (b) => b.length > 20 })) === 101);

const chatty = await client();
for (let i = 0; i < 1000; i++) chatty.send(`{"type":"ping","ts":${i}}`);
for (let i = 0; i < 400 && chatty.log.length < 1000; i++) await sleep(5);
ok('1000 pings on one client, answered in order', chatty.log.length === 1000 && chatty.log.every((t, i) => t === `{"type":"pong","ts":${i}}`));
chatty.socket.destroy();

// A subscriber that never reads must not hold up the others, and is dropped in the end.
const stuck = net.connect({ port: Number(port), host: '127.0.0.1' });
stuck.on('error', () => {});
stuck.write(upgrade);
await new Promise((r) => stuck.once('data', r));
stuck.pause();
const footprint = () => Number(/\d+/.exec(spawnSync('ps', ['-o', 'rss=', '-p', String(child.pid)]).stdout.toString())[0]) / 1024;
const huge = 'z'.repeat(60000);
const t0 = performance.now();
let bad = 0;
for (let i = 0; i < 400; i++) if ((await post('/v1/panes/big/messages', { role: 'agent', body: huge })).status !== 201) bad++;
ok(`400 large events with a stuck subscriber (${Math.round(performance.now() - t0)} ms, ${Math.round(footprint())} MB resident)`, bad === 0);
stuck.destroy();

// Clients that vanish at every stage.
for (let i = 0; i < 200; i++) { const s = net.connect({ port: Number(port), host: '127.0.0.1' }); s.on('error', () => {}); s.write(i % 3 === 0 ? upgrade : i % 3 === 1 ? request('POST', '/v1/exec', { cmd: 'seq', args: ['2000'] }) : 'GET /v1/pa'); setTimeout(() => (i % 2 ? s.resetAndDestroy() : s.destroy()), i % 7); }
await sleep(500);
ok('healthy after 200 clients vanished', (await call('GET', '/health')).status === 200);
const fds = () => spawnSync('lsof', ['-nP', '-a', '-p', String(child.pid), '-iTCP', '-sTCP:ESTABLISHED,CLOSE_WAIT,FIN_WAIT_2']).stdout.toString().split('\n').filter((l) => l.includes('TCP')).length;
for (let i = 0; i < 20 && fds() > 1; i++) await sleep(200);
ok('no sockets are leaked', fds() === 1, `${fds()} left`);
ok('no zombie children', !spawnSync('ps', ['-o', 'stat=,ppid=', '-A']).stdout.toString().split('\n').some((l) => l.trim().startsWith('Z') && l.trim().endsWith(` ${child.pid}`)));

// Shutdown finishes the running command and says goodbye.
const last = post('/v1/exec', { cmd: 'seq', args: ['10000'] });
await sleep(3);
child.kill('SIGTERM');
ok('a command running at SIGTERM is answered', (await last.catch((e) => ({ status: String(e) }))).status === 200);
ok('SIGTERM exits with 0', (await child.done) === 0);
child = await start();
ok('restarts on the same file and port', (await call('GET', '/v1/panes')).json.panes.length === 3);
const second = spawnSync(binary, ['--port', port, '--db', join(dir, 'c.sqlite')], { encoding: 'utf8' });
ok('a taken port is a clear error', second.status === 1 && second.stderr.includes('bind'));
ok('an impossible database path is a clear error', spawnSync(binary, ['--port', '0', '--db', '/nope/x'], { encoding: 'utf8' }).stderr.includes('unable to open'));
child.kill('SIGINT');
ok('SIGINT exits with 0', (await child.done) === 0);
ok('nothing on stderr', stderr === '', stderr.slice(0, 2000));
watcher.socket.destroy();
rmSync(dir, { recursive: true, force: true });
console.log(`${binary}: ${passed}/${passed + failed}`);
process.exit(failed ? 1 : 0);
