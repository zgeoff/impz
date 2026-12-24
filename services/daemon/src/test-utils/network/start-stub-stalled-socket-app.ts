import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import type { Socket } from 'node:net';
import invariant from 'tiny-invariant';

const WEBSOCKET_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

// A WebSocket service that accepts each connection, then reads nothing more from it. Bun's own server
// always reads, so this one answers the handshake over plain TCP.
export async function startStubStalledSocketApp(stack: Readonly<AsyncDisposableStack>) {
  const sockets: Socket[] = [];

  const server = createServer((socket) => {
    sockets.push(socket);
    socket.on('error', () => {});

    let head = '';

    socket.on('data', (chunk) => {
      head += chunk.toString('latin1');

      if (!head.endsWith('\r\n\r\n')) {
        return;
      }

      const key = /sec-websocket-key: (?<key>\S+)/iu.exec(head)?.groups?.['key'];

      invariant(key !== undefined, 'a WebSocket handshake carries a key');

      const accept = createHash('sha1').update(`${key}${WEBSOCKET_GUID}`).digest('base64');

      socket.write(
        [
          'HTTP/1.1 101 Switching Protocols',
          'upgrade: websocket',
          'connection: Upgrade',
          `sec-websocket-accept: ${accept}`,
          '\r\n',
        ].join('\r\n'),
      );

      socket.pause();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  stack.defer(() => {
    for (const socket of sockets) {
      socket.destroy();
    }

    server.close();
  });

  const address = server.address();

  invariant(typeof address === 'object' && address !== null);

  return { port: address.port, origin: `http://127.0.0.1:${String(address.port)}` };
}
