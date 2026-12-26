/** Herdr Pocket core bridge: panes and messages in SQLite, live events over WebSocket. */
import { parseArgs } from 'node:util';
import { Hub } from './hub.mjs';
import { createBridge } from './server.mjs';
import { Store } from './store.mjs';

const { values } = parseArgs({
  options: {
    port: { type: 'string', default: '18790' },
    db: { type: 'string', default: './bridge.sqlite' },
    token: { type: 'string', default: 'bench-secret-token' },
  },
});

const store = new Store(values.db);
const hub = new Hub();
const server = createBridge({ store, hub, token: values.token });

server.listen(Number(values.port), '127.0.0.1', () => {
  console.log(`node-bridge listening on http://127.0.0.1:${server.address().port}`);
});

function shutdown() {
  server.close(() => store.close());
  hub.closeAll();
  server.closeIdleConnections();
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
