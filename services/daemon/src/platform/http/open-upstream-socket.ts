import type { UpstreamSocket } from '@impz/shared/sockets/types';
import invariant from 'tiny-invariant';
import type { StartTimer } from '../process/start-timer';

interface OpenOptions {
  readonly timeoutMs: number;
  readonly startTimer: StartTimer;

  readonly ca?: readonly string[];
  readonly signal?: AbortSignal;
}

export function openUpstreamSocket(
  target: string,
  protocols: readonly string[],
  headers: Readonly<Headers>,
  options: Readonly<OpenOptions>,
): Promise<UpstreamSocket> {
  return new Promise((resolve, reject) => {
    const signal = options.signal;

    signal?.throwIfAborted();

    const socketOptions: Bun.WebSocketOptions = {
      protocols: [...protocols],
      headers: Object.fromEntries(headers),
      ...(options.ca !== undefined && { tls: { ca: [...options.ca] } }),
    };

    // Bun's WebSocket takes headers in an options object. bun-types defer to
    // lib.dom's constructor, which takes none, when lib.dom is loaded, as it is
    // in the dashboard's type check, which reads this module.
    const socket: unknown = Reflect.construct(WebSocket, [target, socketOptions]);

    invariant(isUpstreamSocket(socket));

    socket.binaryType = 'arraybuffer';

    const cancelTimer = options.startTimer(() => {
      signal?.removeEventListener('abort', handleAbort);
      socket.close();

      reject(new Error('timed out'));
    }, options.timeoutMs);

    const handleAbort = () => {
      cancelTimer();

      socket.close();

      const reason: unknown = signal?.reason;

      const error =
        reason instanceof Error
          ? reason
          : new Error('the WebSocket handshake was aborted', { cause: reason });

      reject(error);
    };

    signal?.addEventListener('abort', handleAbort, { once: true });

    socket.addEventListener('open', () => {
      cancelTimer();
      signal?.removeEventListener('abort', handleAbort);
      resolve(socket);
    });

    socket.addEventListener('error', () => {
      cancelTimer();
      signal?.removeEventListener('abort', handleAbort);
      reject(new Error('connection failed'));
    });
  });
}

function isUpstreamSocket(socket: unknown): socket is UpstreamSocket {
  return socket instanceof WebSocket && 'terminate' in socket;
}
