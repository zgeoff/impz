import type { ExecSocket } from '@impz/client';
import { ignoreRejection } from '@zgeoff/std';
import { createRouteMessages } from './create-route-messages';
import type { createRouteSessions } from './create-route-sessions';
import type { RequestFacts, RouteSocket, SocketRoute } from './types';

export function openInnerSocket(
  sessions: ReturnType<typeof createRouteSessions>,
  route: SocketRoute,
  request: Request,
  from: RequestFacts,
): ExecSocket {
  const inbound = createRouteMessages();
  const outbound = createRouteMessages();

  const events = new EventTarget();

  const state: { readyState: ExecSocket['readyState']; code: number; reason: string } = {
    readyState: 0,
    code: 1000,
    reason: '',
  };

  const close = (code = 1000, reason = '', deliver = false): void => {
    if (state.readyState === 3) {
      return;
    }

    state.readyState = deliver ? 2 : 3;
    state.code = code;
    state.reason = reason;

    inbound.close();

    const finish = deliver ? 'deliver' : 'discard';

    outbound.close(finish);
  };

  const end = () => {
    close(1008, 'caller ended');
  };

  const host: RouteSocket = {
    messages: inbound.messages,
    send: outbound.send,
    close: (code, reason) => {
      close(code, reason, code === 1000);
    },
  };

  const relay = async (): Promise<void> => {
    if (sessions.stopping.aborted) {
      close(1012, 'impd is restarting');
    }

    if (from.inProcess?.ended.aborted === true) {
      end();
    }

    if (state.readyState === 0) {
      state.readyState = 1;

      events.dispatchEvent(new Event('open'));

      if (state.readyState === 1) {
        sessions.accept(host, route, request, from);
      }
    }

    for await (const frame of outbound.messages) {
      if (state.readyState === 3) {
        break;
      }

      events.dispatchEvent(
        new MessageEvent('message', {
          data: typeof frame === 'string' ? frame : Uint8Array.from(frame).buffer,
        }),
      );
    }

    sessions.remove(host);
    from.inProcess?.ended.removeEventListener('abort', end);
    state.readyState = 3;

    events.dispatchEvent(new CloseEvent('close', { code: state.code, reason: state.reason }));
  };

  from.inProcess?.ended.addEventListener('abort', end, { once: true });

  queueMicrotask(() => {
    ignoreRejection(relay(), 'The closed socket ends the relay.');
  });

  return {
    binaryType: 'arraybuffer',
    get readyState() {
      return state.readyState;
    },
    get bufferedAmount() {
      return inbound.readBytes();
    },
    send: (data) => {
      if (state.readyState !== 1) {
        return;
      }

      if (inbound.isFull()) {
        close(1009, 'reader too slow');

        return;
      }

      if (typeof data === 'string') {
        ignoreRejection(inbound.send(data), 'The peer is open.');
      } else if (ArrayBuffer.isView(data)) {
        ignoreRejection(
          inbound.send(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)),
          'The peer is open.',
        );
      } else if (data instanceof ArrayBuffer) {
        ignoreRejection(inbound.send(new Uint8Array(data)), 'The peer is open.');
      } else {
        throw new Error('Only byte and text frames are supported');
      }
    },
    close,
    addEventListener: (type: string, listener: Parameters<EventTarget['addEventListener']>[1]) => {
      events.addEventListener(type, listener);
    },
  };
}
