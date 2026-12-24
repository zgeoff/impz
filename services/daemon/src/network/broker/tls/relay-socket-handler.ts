import type { ServerWebSocket, WebSocketHandler } from 'bun';
import { closeUpstream } from '../../../platform/http/close-upstream';
import { sendOrClose } from '../../../platform/http/send-or-close';
import { sendUpstreamOrClose } from '../../../platform/http/send-upstream-or-close';
import { toSendableCloseCode } from '../../../platform/http/to-sendable-close-code';
import type { UpstreamSocket } from '../../../platform/http/types';
import { startRealTimer } from '../../../platform/process/start-real-timer';
import type { ConnectionAudit } from './plan-upgrade';

export interface RelayData {
  readonly upstream: UpstreamSocket;
  readonly pending: (string | ArrayBuffer)[];
  readonly handleEarlyMessage: (event: MessageEvent<string | ArrayBuffer>) => void;
  readonly audit: ConnectionAudit;
  readonly untrack: () => void;
  readonly maxQueueBytes: number;

  readonly guest: { socket: ServerWebSocket<RelayData> | null };
}

export const RELAY_SOCKET_HANDLER: WebSocketHandler<RelayData> = {
  open: (ws) => {
    const data = ws.data;

    data.guest.socket = ws;

    data.upstream.removeEventListener('message', data.handleEarlyMessage);

    for (const message of data.pending.splice(0)) {
      data.audit.addResponseBytes(measureMessage(message));

      sendOrClose(ws, message);
    }

    data.upstream.addEventListener('message', (event: MessageEvent<string | ArrayBuffer>) => {
      data.audit.addResponseBytes(measureMessage(event.data));

      // Bun drops a message once a guest that reads nothing has 16 MiB queued, and sendOrClose then
      // closes the socket. No test here fills that backlog: it takes over 100 MiB to build.
      sendOrClose(ws, event.data);
    });

    // no close can come earlier: Bun runs `open` inside server.upgrade, in the
    // same task as the upstream's open event
    data.upstream.addEventListener('close', (event) => {
      ws.close(toSendableCloseCode(event.code), event.reason);
    });
  },
  message: (ws, message) => {
    if (sendUpstreamOrClose(ws, ws.data.upstream, message, ws.data.maxQueueBytes)) {
      ws.data.audit.addRequestBytes(measureMessage(message));
    }
  },
  close: (ws, code, reason) => {
    ws.data.untrack();
    ws.data.audit.recordClose();

    closeUpstream(ws.data.upstream, code, reason, startRealTimer);
  },
};

function measureMessage(message: string | ArrayBuffer | Uint8Array): number {
  return typeof message === 'string' ? Buffer.byteLength(message) : message.byteLength;
}
