import type { ServerWebSocket } from 'bun';
import type { UpstreamSocket } from './types';

// the same limit that Bun puts on what it queues for a client that reads too slowly
const MAX_QUEUE_BYTES = 16 * 1024 * 1024;

// "try again later" in IANA's list of WebSocket close codes
const FELL_BEHIND_CODE = 1013;

// Bun's WebSocket client queues without a limit and can't pause the sender, and only terminate frees
// the queue at once. The check runs before the send, so one message as large as the limit still
// reaches an upstream that keeps up.
export function sendUpstreamOrClose(
  socket: Pick<ServerWebSocket<unknown>, 'close'>,
  upstream: Pick<UpstreamSocket, 'bufferedAmount' | 'send' | 'terminate'>,
  message: string | Buffer<ArrayBuffer>,
  maxQueueBytes = MAX_QUEUE_BYTES,
): boolean {
  if (upstream.bufferedAmount >= maxQueueBytes) {
    socket.close(FELL_BEHIND_CODE, 'the service fell behind');
    upstream.terminate();

    return false;
  }

  upstream.send(message);

  return true;
}
