import { createConnection } from 'node:net';

interface StubTunnelOptions {
  readonly proxyPort: number;
  readonly address: string;
  readonly target: string;
}

export async function startStubBrokerTunnel(
  stack: Readonly<AsyncDisposableStack>,
  options: Readonly<StubTunnelOptions>,
) {
  const established = Promise.withResolvers<void>();
  const connected = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const state = { open: true, reply: '' };

  const socket = createConnection(
    { host: '127.0.0.1', port: options.proxyPort, localAddress: options.address },
    () => {
      connected.resolve();
    },
  );

  stack.defer(() => {
    socket.destroy();
  });

  socket.on('data', (chunk: Buffer) => {
    state.reply += chunk.toString();

    if (state.reply.startsWith('HTTP/1.1 200')) {
      established.resolve();
    }
  });

  socket.on('error', (error) => {
    connected.reject(error);
  });

  socket.once('close', () => {
    state.open = false;

    // a refusal can come in several chunks, so the whole of it is known only at the end
    if (state.reply !== '') {
      established.reject(new Error(state.reply));
    }

    closed.resolve();
  });

  await connected.promise;

  return {
    established: established.promise,
    closed: closed.promise,
    sendHead: (): void => {
      socket.write(`CONNECT ${options.target} HTTP/1.1\r\nHost: ${options.target}\r\n\r\n`);
    },
    isOpen: () => state.open,
  };
}
