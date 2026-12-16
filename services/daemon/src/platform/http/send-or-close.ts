import type { ServerWebSocket } from 'bun';

// RFC 6455's try again later: the server cannot keep up with this connection
const FELL_BEHIND_CODE = 1013;

// Bun drops a message once more than 16 MiB is queued for a client that reads nothing, and answers 0;
// closeOnBackpressureLimit left TLS sockets on a unix listener open, so the close is made here.
// No test fills that backlog, because the input takes over 100 MiB to build.
export function sendOrClose(
  socket: Pick<ServerWebSocket<unknown>, 'send' | 'close'>,
  message: string | ArrayBuffer | Uint8Array,
): void {
  if (socket.send(message) === 0) {
    socket.close(FELL_BEHIND_CODE, 'the client fell behind');
  }
}
