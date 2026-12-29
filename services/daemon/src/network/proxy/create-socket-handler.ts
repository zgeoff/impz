import type { WebSocketHandler } from 'bun';
import type { SocketData } from '../../platform/http/proxy/types';
import { sendOrClose } from '../../platform/http/send-or-close';
import { sendUpstreamOrClose } from '../../platform/http/send-upstream-or-close';
import { toSendableCloseCode } from '../../platform/http/to-sendable-close-code';

export function createSocketHandler(maxQueueBytes?: number): WebSocketHandler<SocketData> {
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
      sendUpstreamOrClose(ws, ws.data.upstream, message, maxQueueBytes);
    },
    close: (ws, code, reason) => {
      ws.data.release();

      if (ws.data.upstream.readyState <= WebSocket.OPEN) {
        ws.data.upstream.close(toSendableCloseCode(code), reason);
      }
    },
  };
}
