import { mkdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import type { Socket } from 'node:net';
import { dirname } from 'node:path';

// A Firecracker vsock socket whose guest never answers a CONNECT, so the test decides when it does.
// `connected` resolves with each connection once its CONNECT line has arrived, in the order they
// came, and takes no timer, so a test under fake timers can wait on it.
export async function startHoldingVsock(
  path: string,
  options: Readonly<{
    connections: number;
    stack: Readonly<AsyncDisposableStack>;
  }>,
) {
  const arrivals = Array.from({ length: options.connections }, () =>
    Promise.withResolvers<Socket>(),
  );

  const held: Socket[] = [];
  let arrived = 0;

  mkdirSync(dirname(path), { recursive: true });

  // takes the place of an agent that listens there already
  rmSync(path, { force: true });

  const server = createServer((socket) => {
    held.push(socket);
    socket.on('error', () => {});

    socket.once('data', () => {
      arrivals[arrived]?.resolve(socket);
      arrived += 1;
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(path, resolve);
  });

  options.stack.defer(() => {
    for (const socket of held) {
      socket.destroy();
    }

    server.close();
  });

  return { connected: Promise.all(arrivals.map((arrival) => arrival.promise)) };
}
