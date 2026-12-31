import type { Socket } from 'node:net';
import { MAX_HEAD_BYTES, findHeadEnd } from './connect-head';

interface HeadRead {
  readonly head: string;

  // what the guest sent behind its head
  readonly rest: Uint8Array;
}

// Reads up to the end of the guest's first head, and leaves the socket paused. Null when the socket
// closes, the deadline passes or the head gets too long first.
export function readConnectHead(socket: Socket, deadline: AbortSignal): Promise<HeadRead | null> {
  const done = Promise.withResolvers<HeadRead | null>();
  const chunks: Uint8Array[] = [];

  const resolveRead = (result: HeadRead | null): void => {
    deadline.removeEventListener('abort', onDeadline);
    socket.off('data', onData);
    socket.off('close', onClose);
    socket.pause();
    done.resolve(result);
  };

  const onData = (chunk: Uint8Array): void => {
    chunks.push(chunk);

    const buffered = Buffer.concat(chunks);
    const end = findHeadEnd(buffered);

    if (end !== null) {
      resolveRead({
        head: buffered.subarray(0, end).toString('latin1'),
        rest: buffered.subarray(end),
      });
    } else if (buffered.length > MAX_HEAD_BYTES) {
      resolveRead(null);
    }
  };

  const onClose = (): void => {
    resolveRead(null);
  };

  const onDeadline = (): void => {
    resolveRead(null);
  };

  if (deadline.aborted) {
    resolveRead(null);

    return done.promise;
  }

  deadline.addEventListener('abort', onDeadline, { once: true });
  socket.on('data', onData);
  socket.once('close', onClose);

  return done.promise;
}
