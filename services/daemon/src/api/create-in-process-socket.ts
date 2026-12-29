import type { ExecSocket } from '@impz/client';
import { getErrorMessage } from '@impz/shared';
import { ignoreRejection } from '@zgeoff/std';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import type { FrameSession, SocketPeer } from './types';

type ReadyState = ExecSocket['readyState'];

const OPEN: ReadyState = 1;
const CLOSED: ReadyState = 3;
const CLOSE_NORMAL = 1000;
const CLOSE_REFUSED = 1008;

export function createInProcessSocket(
  accept: (peer: SocketPeer) => FrameSession | null | Promise<FrameSession | null>,
): ExecSocket {
  const events = new EventTarget();

  const state: { readyState: ReadyState; server: FrameSession | null } = {
    readyState: 0,
    server: null,
  };

  const emitEvent = (buildEvent: () => Event): void => {
    // Every delivery waits a microtask, as a real WebSocket's would.
    queueMicrotask(() => {
      events.dispatchEvent(buildEvent());
    });
  };

  const stopSocket = (code: number, reason: string): void => {
    if (state.readyState === CLOSED) {
      return;
    }

    state.readyState = CLOSED;
    state.server?.close();
    emitEvent(() => new CloseEvent('close', { code, reason }));
  };

  const peer: SocketPeer = {
    sendText: (text) => {
      emitEvent(() => new MessageEvent('message', { data: text }));
    },
    sendBinary: (data) => {
      // The sender may reuse its buffer before the delivery.
      const copy = Uint8Array.from(data).buffer;

      emitEvent(() => new MessageEvent('message', { data: copy }));

      return true;
    },
    close: (code = CLOSE_NORMAL, reason = '') => {
      stopSocket(code, reason);
    },
    readBufferedAmount: () => 0,
  };

  const openServer = async (): Promise<void> => {
    const server = await acceptOrRefuse(accept, peer);

    if (state.readyState === CLOSED) {
      server?.close();

      return;
    }

    state.server = server;

    if (server === null) {
      stopSocket(CLOSE_REFUSED, 'unauthorized');

      return;
    }

    state.readyState = OPEN;

    events.dispatchEvent(new Event('open'));
  };

  queueMicrotask(() => {
    ignoreRejection(openServer(), 'acceptOrRefuse logs a failure and refuses the socket');
  });

  const handleIncoming = (message: string | Uint8Array): void => {
    queueMicrotask(() => {
      if (state.readyState === OPEN) {
        state.server?.receive(message);
      }
    });
  };

  return {
    binaryType: 'arraybuffer',
    get readyState() {
      return state.readyState;
    },
    bufferedAmount: 0,
    send: (data) => {
      if (typeof data === 'string') {
        handleIncoming(data);
      } else if (ArrayBuffer.isView(data)) {
        handleIncoming(
          Uint8Array.from(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)),
        );
      }
    },
    close: () => {
      stopSocket(CLOSE_NORMAL, '');
    },

    addEventListener: (type: string, listener: Parameters<EventTarget['addEventListener']>[1]) => {
      events.addEventListener(type, listener);
    },
  };
}

// A rejected accept refuses the socket, so the client reads a close and not a stalled connect.
async function acceptOrRefuse(
  accept: (peer: SocketPeer) => FrameSession | null | Promise<FrameSession | null>,
  peer: SocketPeer,
): Promise<FrameSession | null> {
  try {
    return await accept(peer);
  } catch (error) {
    getImpdLogger('api').error('refused an in-process socket, as its accept failed: {error}', {
      error: getErrorMessage(error),
    });

    return null;
  }
}
