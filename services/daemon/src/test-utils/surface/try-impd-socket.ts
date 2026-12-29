interface ProbeOptions {
  readonly headers: Readonly<Record<string, string>>;
  readonly frame?: Readonly<Record<string, unknown>>;
}

export function buildImpdSocketUrl(port: string, path: string, query: string): string {
  return `ws://127.0.0.1:${port}${path}?${query}`;
}

export async function tryImpdSocket(
  port: string,
  path: string,
  query: string,
  options: ProbeOptions,
): Promise<string> {
  const socket = new WebSocket(buildImpdSocketUrl(port, path, query), { headers: options.headers });

  const outcome = Promise.withResolvers<string>();

  socket.addEventListener('open', () => {
    if (options.frame === undefined) {
      outcome.resolve('opened');
    } else {
      socket.send(JSON.stringify(options.frame));
    }
  });

  socket.addEventListener('message', (event) => {
    outcome.resolve(String(event.data));
  });

  socket.addEventListener('error', () => {
    outcome.resolve('rejected');
  });

  // A refused upgrade fires error before close.
  socket.addEventListener('close', () => {
    outcome.resolve('closed');
  });

  try {
    return await outcome.promise;
  } finally {
    socket.close();
  }
}
