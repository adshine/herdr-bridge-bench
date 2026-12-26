/** REST routes and the WebSocket upgrade. */
import { createServer, STATUS_CODES } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { run } from './exec.mjs';
import { HttpError } from './http-error.mjs';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 1_000;
const MAX_BODY = 2 * 1024 * 1024;

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HttpError(413, 'body too large');
    chunks.push(chunk);
  }
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    throw new HttpError(400, 'invalid JSON body');
  }
  if (body === null || typeof body !== 'object') throw new HttpError(400, 'expected a JSON object');
  return body;
}

function requireStrings(body, ...names) {
  for (const name of names) {
    if (typeof body[name] !== 'string') throw new HttpError(400, `${name} must be a string`);
  }
}

function paneNotFound() {
  return new HttpError(404, 'pane not found');
}

function decodeId(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new HttpError(400, 'bad pane id');
  }
}

function messageLimit(query) {
  const raw = query.get('limit');
  if (raw === null) return DEFAULT_LIMIT;
  if (!/^\d+$/.test(raw)) throw new HttpError(400, 'limit must be a whole number');
  return Math.min(Number(raw), MAX_LIMIT);
}

export function createBridge({ store, hub, token }) {
  const started = performance.now();
  const expected = Buffer.from(token);

  const tokenMatches = (candidate) => {
    const given = Buffer.from(candidate ?? '');
    return given.length === expected.length && timingSafeEqual(given, expected);
  };
  const bearer = (header) => /^bearer (.*)$/i.exec(header ?? '')?.[1].trim();

  const listPanes = () => [200, { ok: true, panes: store.panes() }];

  const createPane = async (req) => {
    const body = await readJson(req);
    requireStrings(body, 'id', 'workspace_id', 'title', 'cwd');
    if (!body.id.trim()) throw new HttpError(400, 'id must not be empty');
    const pane = store.createPane(body);
    if (!pane) throw new HttpError(409, 'pane already exists');
    hub.publish({ type: 'pane_created', pane });
    return [201, { ok: true, pane }];
  };

  const renamePane = async (req, id) => {
    const body = await readJson(req);
    requireStrings(body, 'title');
    const pane = store.renamePane(id, body.title);
    if (!pane) throw paneNotFound();
    hub.publish({ type: 'pane_renamed', paneId: id, title: pane.title, updatedAt: pane.updated_at });
    return [200, { ok: true, paneId: id, title: pane.title }];
  };

  const addMessage = async (req, id) => {
    const { role, body } = await readJson(req);
    if (role !== 'user' && role !== 'agent') throw new HttpError(400, 'role must be user or agent');
    requireStrings({ body }, 'body');
    const message = store.addMessage(id, role, body);
    if (!message) throw paneNotFound();
    hub.publish({ type: 'pane_message', paneId: id, message });
    return [201, { ok: true, messageId: message.id }];
  };

  const listMessages = (req, id, query) => {
    const messages = store.messages(id, messageLimit(query));
    if (!messages) throw paneNotFound();
    return [200, { ok: true, messages }];
  };

  const exec = async (req) => {
    const { cmd, args = [] } = await readJson(req);
    if (typeof cmd !== 'string' || !Array.isArray(args) || !args.every((a) => typeof a === 'string')) {
      throw new HttpError(400, 'expected {"cmd":"...","args":["..."]}');
    }
    return [200, { ok: true, ...(await run({ cmd, args }, hub)) }];
  };

  const routes = [
    [/^\/v1\/panes$/, { GET: listPanes, POST: createPane }],
    [/^\/v1\/panes\/([^/]+)\/rename$/, { POST: renamePane }],
    [/^\/v1\/panes\/([^/]+)\/messages$/, { GET: listMessages, POST: addMessage }],
    [/^\/v1\/exec$/, { POST: exec }],
    [/^\/health$/, { GET: () => [200, { ok: true, engine: 'node', uptime_ms: Math.trunc(performance.now() - started) }] }],
  ];

  const route = (req) => {
    const [path, search] = req.url.split('?', 2);
    if (path.startsWith('/v1/') && !tokenMatches(bearer(req.headers.authorization))) {
      throw new HttpError(401, 'unauthorized');
    }
    for (const [pattern, methods] of routes) {
      const match = pattern.exec(path);
      if (!match) continue;
      const handler = methods[req.method];
      if (!handler) throw new HttpError(405, 'method not allowed');
      return handler(req, match[1] && decodeId(match[1]), new URLSearchParams(search));
    }
    if (path === '/ws') {
      const { searchParams } = new URL(req.url, 'http://localhost');
      throw tokenMatches(searchParams.get('token'))
        ? new HttpError(426, 'expected a WebSocket upgrade')
        : new HttpError(401, 'unauthorized');
    }
    throw new HttpError(404, 'no such route');
  };

  const server = createServer(async (req, res) => {
    let status;
    let body;
    try {
      [status, body] = await route(req);
    } catch (err) {
      if (!(err instanceof HttpError)) console.error('internal error:', err);
      status = err instanceof HttpError ? err.status : 500;
      body = { ok: false, error: err instanceof HttpError ? err.message : 'internal error' };
      // An unread body would otherwise be parsed as the next request.
      if (!req.complete) res.setHeader('Connection', 'close');
    }
    const json = Buffer.from(JSON.stringify(body));
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': json.length });
    res.end(json);
  });

  server.on('upgrade', (req, socket, head) => {
    const refuse = (status) => {
      socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    };
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname !== '/ws') return refuse(404);
    if (!tokenMatches(url.searchParams.get('token'))) return refuse(401);
    const { upgrade, 'sec-websocket-version': version, 'sec-websocket-key': key } = req.headers;
    if (upgrade.toLowerCase() !== 'websocket' || version !== '13') return refuse(426);
    if (!key) return refuse(400);
    hub.accept(req, socket, head);
  });

  return server;
}
