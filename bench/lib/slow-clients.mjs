/** Child process: N WebSocket clients that stop reading, then on `resume` read everything they are owed. */
import { openWsOrThrow } from './net.mjs';

const [port, count] = process.argv.slice(2).map(Number);
const clients = await Promise.all(Array.from({ length: count }, async () => {
  const ws = await openWsOrThrow(port);
  const client = { ws, events: 0, closed: false };
  ws.onText = (text) => { if (text.includes('"exec_chunk"')) client.events++; };
  ws.onClose = () => { client.closed = true; };
  ws.socket.pause();
  return client;
}));

process.on('message', ({ resume: expected }) => {
  clients.forEach((c) => c.ws.socket.resume());
  const t0 = performance.now();
  const timer = setInterval(() => {
    if (performance.now() - t0 < 25_000 && clients.some((c) => !c.closed && c.events < expected)) return;
    clearInterval(timer);
    process.send({ settled: {
      complete: clients.filter((c) => c.events === expected).length,
      dropped: clients.filter((c) => c.closed).length,
      fewestEvents: Math.min(...clients.map((c) => c.events)),
      drainMs: performance.now() - t0,
    } });
  }, 20);
});
process.send({ paused: true });
