/** Does no work: answers every read with fixed bytes. Shows the fastest the load client can go. */
import net from 'node:net';
const body = 'x'.repeat(Number(process.argv[2]));
const reply = Buffer.from(`HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
const server = net.createServer({ noDelay: true }, (s) => { s.on('data', () => s.write(reply)); s.on('error', () => {}); });
server.listen(0, '127.0.0.1', () => process.send(server.address().port));
