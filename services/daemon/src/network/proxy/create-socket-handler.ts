import type { WebSocketHandler } from 'bun';
import { closeUpstream } from '../../platform/http/close-upstream';
import { sendOrClose } from '../../platform/http/send-or-close';
import { sendUpstreamOrClose } from '../../platform/http/send-upstream-or-close';
import { toSendableCloseCode } from '../../platform/http/to-sendable-close-code';
import type { UpstreamSocket } from '../../platform/http/types';
import type { StartTimer } from '../../platform/process/start-timer';

export interface SocketData {
  readonly upstream: UpstreamSocket;
  readonly release: () => void;

  readonly pending: (string | ArrayBuffer)[];
  readonly handleEarlyMessage: (event: MessageEvent<string | ArrayBuffer>) => void;
}

interface SocketHandlerOptions {
  readonly maxUpstreamQueueBytes: number;
  readonly startTimer: StartTimer;
}

// relays messages between a client of the wake proxy and an imp
export function createSocketHandler(options: SocketHandlerOptions): WebSocketHandler<SocketData> {
  return {
    open: (ws) => {
      const upstream = ws.data.upstream;

      upstream.removeEventListener('message', ws.data.handleEarlyMessage);

      for (const message of ws.data.pending.splice(0)) {
        sendOrClose(ws, message);
      }

      upstream.addEventListener('message', (event: MessageEvent<string | ArrayBuffer>) => {
        sendOrClose(ws, event.data);
      });

      // no close can come earlier: Bun runs `open` inside server.upgrade,
      // in the same task as the upstream's open event
      upstream.addEventListener('close', (event) => {
        ws.close(toSendableCloseCode(event.code), event.reason);
      });
    },
    message: (ws, message) => {
      sendUpstreamOrClose(ws, ws.data.upstream, message, options.maxUpstreamQueueBytes);
    },
    close: (ws, code, reason) => {
      ws.data.release();

      closeUpstream(ws.data.upstream, code, reason, options.startTimer);
    },
  };
}
