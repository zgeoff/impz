import type { ExecSocket } from '@impz/client';
import { getErrorMessage } from '@impz/shared';
import { ignoreRejection } from '@zgeoff/std';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { ExecPeer } from './exec-session';

export interface InProcessServer {
  readonly handleMessage: (message: unknown) => void;
  readonly handleClose: () => void;
}

type ReadyState = ExecSocket['readyState'];

const OPEN: ReadyState = 1;
const CLOSED: ReadyState = 3;
const CLOSE_NORMAL = 1000;
const CLOSE_REFUSED = 1008;

export function createInProcessSocket(
  accept: (peer: ExecPeer) => InProcessServer | null | Promise<InProcessServer | null>,
): ExecSocket {
  const events = new EventTarget();

  const state: { readyState: ReadyState; server: InProcessServer | null } = {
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
    state.server?.handleClose();
    emitEvent(() => new CloseEvent('close', { code, reason }));
  };

  const peer: ExecPeer = {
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
      server?.handleClose();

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

  const handleIncoming = (message: unknown): void => {
    queueMicrotask(() => {
      if (state.readyState === OPEN) {
        state.server?.handleMessage(message);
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
        handleIncoming(parseControl(data));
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
  accept: (peer: ExecPeer) => InProcessServer | null | Promise<InProcessServer | null>,
  peer: ExecPeer,
): Promise<InProcessServer | null> {
  try {
    return await accept(peer);
  } catch (error) {
    getImpdLogger('api').error('refused an exec socket, as its accept failed: {error}', {
      error: getErrorMessage(error),
    });

    return null;
  }
}

// Elysia hands a WebSocket route a text frame as parsed JSON, or as the raw string when it is not
// JSON.
function parseControl(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
