/** Raw keep-alive HTTP and WebSocket clients, kept minimal so the client costs little CPU. */
import net from 'node:net';
import { randomBytes } from 'node:crypto';

export const TOKEN = 'bench-secret-token';
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function request(method, path, body, auth = `Bearer ${TOKEN}`) {
  const payload = body === undefined ? '' : JSON.stringify(body);
  return Buffer.from(
    `${method} ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\n${auth ? `Authorization: ${auth}\r\n` : ''}` +
      (body === undefined ? '' : `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(payload)}\r\n`) +
      `\r\n${payload}`,
  );
}

/** One keep-alive connection that sends one request at a time. */
export class HttpConn {
  static open(port) {
    return new Promise((resolve, reject) => {
      const socket = net.connect({ port, host: '127.0.0.1', noDelay: true }, () => resolve(new HttpConn(socket)));
      socket.once('error', reject);
    });
  }
  constructor(socket) {
    this.socket = socket;
    this.buf = null;
    this.need = -1;
    socket.on('data', (d) => this.onData(d));
    socket.on('error', (e) => this.fail(e));
    socket.on('close', () => this.fail(new Error('connection closed')));
  }
  fail(err) {
    const { reject } = this;
    this.resolve = this.reject = null;
    reject?.(err);
  }
  onData(d) {
    this.buf = this.buf ? Buffer.concat([this.buf, d]) : d;
    if (this.need < 0) {
      const end = this.buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      const head = this.buf.toString('latin1', 0, end);
      const m = /\r\ncontent-length: *(\d+)/i.exec(head);
      if (!m) return this.fail(new Error(`no Content-Length in: ${head}`));
      this.status = Number(head.slice(9, 12));
      this.bodyAt = end + 4;
      this.need = this.bodyAt + Number(m[1]);
    }
    if (this.buf.length < this.need) return;
    const body = this.buf.subarray(this.bodyAt, this.need);
    this.buf = null;
    this.need = -1;
    const { resolve } = this;
    this.resolve = this.reject = null;
    resolve({ status: this.status, body });
  }
  send(bytes) {
    return new Promise((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
      this.socket.write(bytes);
    });
  }
  async json(...args) {
    const { status, body } = await this.send(request(...args));
    return { status, json: JSON.parse(body.toString()) };
  }
  close() {
    this.socket.destroy();
  }
}

function maskedText(text) {
  const payload = Buffer.from(text);
  if (payload.length > 125) throw new Error('client frame too long');
  const mask = randomBytes(4);
  const out = Buffer.alloc(6 + payload.length);
  out[0] = 0x81;
  out[1] = 0x80 | payload.length;
  mask.copy(out, 2);
  for (let i = 0; i < payload.length; i++) out[6 + i] = payload[i] ^ mask[i & 3];
  return out;
}

/** Resolves to `{ status }` when refused, or `{ status: 101, ws }`. */
export function openWs(port, token = TOKEN) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ port, host: '127.0.0.1', noDelay: true });
    const ws = { socket, onText: null, onClose: null, send: (text) => socket.write(maskedText(text)) };
    let buf = Buffer.alloc(0);
    let open = false;
    socket.on('error', (e) => (open ? ws.onClose?.(e) : reject(e)));
    socket.on('close', () => ws.onClose?.());
    socket.write(
      `GET /ws${token === null ? '' : `?token=${token}`} HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
        `Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\n\r\n`,
    );
    socket.on('data', (d) => {
      buf = buf.length ? Buffer.concat([buf, d]) : d;
      if (!open) {
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) return;
        const status = Number(buf.toString('latin1', 9, 12));
        if (status !== 101) {
          resolve({ status });
          return socket.destroy();
        }
        open = true;
        buf = buf.subarray(end + 4);
        resolve({ status, ws });
      }
      let at = 0;
      while (buf.length - at >= 2) {
        let len = buf[at + 1] & 127;
        let head = 2;
        if (len === 126) {
          if (buf.length - at < 4) break;
          len = buf.readUInt16BE(at + 2);
          head = 4;
        } else if (len === 127) throw new Error('unexpected huge frame');
        if (buf.length - at < head + len) break;
        if (buf[at] === 0x81) ws.onText?.(buf.subarray(at + head, at + head + len));
        at += head + len;
      }
      buf = buf.subarray(at);
    });
  });
}

export async function openWsOrThrow(port) {
  const { status, ws } = await openWs(port);
  if (!ws) throw new Error(`websocket refused with ${status}`);
  return ws;
}

/** Sends `total` requests over `concurrency` connections; `make(i)` builds request i. */
export async function load(port, total, concurrency, make, wantStatus) {
  const conns = await Promise.all(Array.from({ length: concurrency }, () => HttpConn.open(port)));
  const latencies = [];
  let next = 0;
  let bodyBytes = 0;
  const t0 = performance.now();
  await Promise.all(
    conns.map(async (conn) => {
      while (next < total) {
        const bytes = make(next++);
        const t = performance.now();
        const res = await conn.send(bytes);
        latencies.push(performance.now() - t);
        if (res.status !== wantStatus) throw new Error(`HTTP ${res.status}: ${res.body}`);
        bodyBytes = res.body.length;
      }
    }),
  );
  const ms = performance.now() - t0;
  conns.forEach((c) => c.close());
  return { perSec: (total / ms) * 1000, ms, bodyBytes, ...percentiles(latencies) };
}

export function percentiles(values) {
  const s = values.toSorted((a, b) => a - b);
  const at = (p) => s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)];
  return { p50: at(0.5), p95: at(0.95), p99: at(0.99) };
}
