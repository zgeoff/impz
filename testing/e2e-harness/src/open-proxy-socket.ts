import { instance } from './instance';
import { buildProxyHost } from './read-through-proxy';

type Message = string | ArrayBuffer;

export interface QueuedSocket {
  readonly socket: WebSocket;
  readonly readMessage: () => Promise<Message>;
  readonly closed: Promise<void>;
}

const TIMEOUT_MS = 30_000;

export function openProxySocket(name: string): Promise<QueuedSocket> {
  const url = `ws://localhost:${String(instance.proxyPort)}/`;

  const socket = new WebSocket(url, { headers: { host: buildProxyHost(name) } });

  const queue: Message[] = [];
  const waiters: (() => void)[] = [];

  socket.binaryType = 'arraybuffer';

  socket.addEventListener('message', (event) => {
    const data: unknown = event.data;

    if (typeof data === 'string' || data instanceof ArrayBuffer) {
      queue.push(data);
      waiters.shift()?.();
    }
  });

  const closed = new Promise<void>((resolve) => {
    socket.addEventListener('close', () => {
      resolve();
    });
  });

  const readMessage = async (): Promise<Message> => {
    if (queue.length === 0) {
      await new Promise<void>((resolve, reject) => {
        const wakeReader = (): void => {
          clearTimeout(timer);
          resolve();
        };

        const timer = setTimeout(() => {
          waiters.splice(waiters.indexOf(wakeReader), 1);

          reject(new Error(`no WebSocket message from ${url} in ${String(TIMEOUT_MS)} ms`));
        }, TIMEOUT_MS);

        waiters.push(wakeReader);
      });
    }

    const message = queue.shift();

    if (message === undefined) {
      throw new Error(`the WebSocket queue for ${url} is empty after a message arrived`);
    }

    return message;
  };

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.close();

      reject(new Error(`the WebSocket to ${url} did not open in ${String(TIMEOUT_MS)} ms`));
    }, TIMEOUT_MS);

    socket.addEventListener('open', () => {
      clearTimeout(timer);
      resolve({ socket, readMessage, closed });
    });

    // After open this rejects a settled promise, which is a no-op.
    socket.addEventListener('close', (event) => {
      clearTimeout(timer);
      reject(new Error(`the WebSocket to ${url} closed: ${String(event.code)} ${event.reason}`));
    });
  });
}

export function sendAndRead(queued: QueuedSocket, message: string): Promise<Message> {
  queued.socket.send(message);

  return queued.readMessage();
}
