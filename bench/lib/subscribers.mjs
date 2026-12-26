/** Child process holding N WebSocket subscribers. Stores raw frames; checks them after timing ends. */
import { openWsOrThrow } from './net.mjs';

const [port, count] = process.argv.slice(2).map(Number);
let target = Infinity;
let total = 0;
const clients = await Promise.all(Array.from({ length: count }, async () => {
  const ws = await openWsOrThrow(port);
  const client = { frames: [], closed: false };
  ws.onText = (text) => {
    client.frames.push(Buffer.from(text));
    if (++total === target) process.send({ done: performance.timeOrigin + performance.now(), total });
  };
  ws.onClose = () => { client.closed = true; };
  return client;
}));

process.on('message', (msg) => {
  if (msg.expect) {
    total = 0;
    target = msg.expect * count;
    clients.forEach((c) => { c.frames = []; });
    process.send({ armed: true });
  } else if (msg.report) {
    const first = Buffer.concat(clients[0].frames);
    process.send({
      report: {
        clients: clients.length,
        stillOpen: clients.filter((c) => !c.closed).length,
        deliveries: total,
        perClient: [...new Set(clients.map((c) => c.frames.length))],
        identicalOrder: clients.every((c) => Buffer.concat(c.frames).equals(first)),
        events: clients[0].frames.map((f) => JSON.parse(f.toString())),
      },
    });
  }
});
process.send({ ready: true });
