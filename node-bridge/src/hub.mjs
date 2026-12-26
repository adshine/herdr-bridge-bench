/** Minimal RFC 6455 server: live event fan-out plus JSON pings. */
import { createHash } from 'node:crypto';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_CLIENT_MESSAGE = 64 * 1024;
/** A client that falls this many bytes behind is disconnected. */
const MAX_BACKLOG = 16 * 1024 * 1024;

const OP = { CONTINUATION: 0, TEXT: 1, BINARY: 2, CLOSE: 8, PING: 9, PONG: 10 };
const CLOSE = { GOING_AWAY: 1001, PROTOCOL: 1002, TOO_BIG: 1009 };

/** One final, unmasked server frame. */
function encodeFrame(opcode, payload) {
  const body = typeof payload === 'string' ? Buffer.from(payload) : payload;
  let header;
  if (body.length < 126) {
    header = Buffer.from([0x80 | opcode, body.length]);
  } else if (body.length < 65536) {
    header = Buffer.from([0x80 | opcode, 126, 0, 0]);
    header.writeUInt16BE(body.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(body.length), 2);
  }
  return Buffer.concat([header, body]);
}

class ProtocolError extends Error {
  constructor(code) {
    super(`websocket close ${code}`);
    this.code = code;
  }
}

/** Reads one masked client frame, or returns null when more bytes are needed. */
function decodeFrame(buf) {
  if (buf.length < 2) return null;
  if (!(buf[1] & 0x80)) throw new ProtocolError(CLOSE.PROTOCOL);
  let length = buf[1] & 0x7f;
  let offset = 2;
  if (length === 126) {
    if (buf.length < 4) return null;
    length = buf.readUInt16BE(2);
    offset = 4;
  } else if (length === 127) {
    if (buf.length < 10) return null;
    length = Number(buf.readBigUInt64BE(2));
    offset = 10;
  }
  if (length > MAX_CLIENT_MESSAGE) throw new ProtocolError(CLOSE.TOO_BIG);
  const end = offset + 4 + length;
  if (buf.length < end) return null;
  const mask = buf.subarray(offset, offset + 4);
  const payload = Buffer.from(buf.subarray(offset + 4, end));
  for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
  return { fin: (buf[0] & 0x80) !== 0, opcode: buf[0] & 0x0f, payload, end };
}

/** The reply to a JSON ping, or null for any other text. */
function pongFor(text) {
  try {
    const message = JSON.parse(text);
    if (message?.type === 'ping' && typeof message.ts === 'number') {
      return JSON.stringify({ type: 'pong', ts: message.ts });
    }
  } catch {
    // Not JSON: ignored, like any other frame the bridge does not understand.
  }
  return null;
}

export class Hub {
  #clients = new Set();
  #queued = [];

  /** Completes the handshake on a socket whose token was already checked. */
  accept(req, socket, head) {
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + GUID).digest('base64');
    socket.setNoDelay(true);
    socket.setTimeout(0);
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    // Events published before this client joined are not for it.
    this.#flush();
    const client = { socket, rx: head, parts: [], partsOpcode: 0, partsLength: 0, closing: false };
    this.#clients.add(client);
    socket.on('data', (chunk) => this.#receive(client, chunk));
    socket.on('end', () => socket.end());
    socket.on('error', () => socket.destroy());
    socket.on('close', () => this.#clients.delete(client));
    if (head.length) this.#receive(client, Buffer.alloc(0));
  }

  /** Sends one event to every client. Events from the same tick share a single write. */
  publish(event) {
    if (this.#clients.size === 0) return;
    this.#queued.push(encodeFrame(OP.TEXT, JSON.stringify(event)));
    if (this.#queued.length === 1) process.nextTick(() => this.#flush());
  }

  #flush() {
    if (this.#queued.length === 0) return;
    const bytes = this.#queued.length === 1 ? this.#queued[0] : Buffer.concat(this.#queued);
    this.#queued = [];
    for (const { socket, closing } of this.#clients) {
      if (closing) continue;
      if (socket.writableLength + bytes.length > MAX_BACKLOG) socket.destroy();
      else socket.write(bytes);
    }
  }

  #receive(client, chunk) {
    client.rx = client.rx.length ? Buffer.concat([client.rx, chunk]) : chunk;
    try {
      while (!client.closing) {
        const frame = decodeFrame(client.rx);
        if (!frame) return;
        client.rx = client.rx.subarray(frame.end);
        this.#onFrame(client, frame);
      }
    } catch (err) {
      if (!(err instanceof ProtocolError)) throw err;
      this.#close(client, err.code);
    }
  }

  #onFrame(client, { fin, opcode, payload }) {
    switch (opcode) {
      case OP.CLOSE:
        client.closing = true;
        client.socket.end(encodeFrame(OP.CLOSE, payload));
        return;
      case OP.PING:
        client.socket.write(encodeFrame(OP.PONG, payload));
        return;
      case OP.PONG:
        return;
      case OP.TEXT:
      case OP.BINARY:
        if (client.parts.length) throw new ProtocolError(CLOSE.PROTOCOL);
        client.partsOpcode = opcode;
        break;
      case OP.CONTINUATION:
        if (!client.parts.length) throw new ProtocolError(CLOSE.PROTOCOL);
        break;
      default:
        throw new ProtocolError(CLOSE.PROTOCOL);
    }
    client.parts.push(payload);
    client.partsLength += payload.length;
    if (client.partsLength > MAX_CLIENT_MESSAGE) throw new ProtocolError(CLOSE.TOO_BIG);
    if (!fin) return;
    const message = Buffer.concat(client.parts);
    client.parts = [];
    client.partsLength = 0;
    const reply = client.partsOpcode === OP.TEXT ? pongFor(message.toString()) : null;
    if (reply) client.socket.write(encodeFrame(OP.TEXT, reply));
  }

  #close(client, code) {
    client.closing = true;
    const payload = Buffer.alloc(2);
    payload.writeUInt16BE(code);
    client.socket.end(encodeFrame(OP.CLOSE, payload));
  }

  closeAll() {
    this.#flush();
    for (const client of this.#clients) {
      if (!client.closing) this.#close(client, CLOSE.GOING_AWAY);
      client.socket.destroySoon();
    }
  }
}
