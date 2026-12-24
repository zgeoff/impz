import type { ServerWebSocket } from 'bun';
import type { UpstreamSocket } from './types';

// the same limit that Bun puts on what it queues for a client that reads too slowly
export const MAX_UPSTREAM_QUEUE_BYTES = 16 * 1024 * 1024;

// RFC 6455's try again later: the upstream cannot keep up with this connection
const FELL_BEHIND_CODE = 1013;

// Passes a client's message on, and returns whether it did. Bun's WebSocket client queues without a
// limit and cannot pause the sender. A plain close keeps the queue until the upstream reads it, so an
// upstream that fell behind is terminated.
export function sendUpstreamOrClose(
  socket: Pick<ServerWebSocket<unknown>, 'close'>,
  upstream: Pick<UpstreamSocket, 'bufferedAmount' | 'send' | 'terminate'>,
  message: string | Buffer<ArrayBuffer>,
  maxQueueBytes: number,
): boolean {
  if (upstream.bufferedAmount >= maxQueueBytes) {
    socket.close(FELL_BEHIND_CODE, 'the service fell behind');
    upstream.terminate();

    return false;
  }

  upstream.send(message);

  return true;
}
