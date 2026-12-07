import invariant from 'tiny-invariant';
import { MOVE_FRAMES, encodeJsonFrame } from '../../imp-ops/moves/move-frames';
import { MOVE_FINISH_HEADER, MOVE_PART_HEADER } from '../../imp-ops/moves/move-header';
import type { FetchHook } from './create-move-hosts';

// Sends the target the whole first part but its END frame, then holds the finish request, so the
// target stays in its receive with the imp and its leases staged and no receipt written. The
// held request ends when the source aborts it.
export function makeStubHeldMoveEnd(onHeld: () => void): FetchHook {
  return async (request, forward) => {
    if (!request.url.endsWith('/move/receive')) {
      return forward();
    }

    if (request.headers.get(MOVE_FINISH_HEADER) !== null) {
      const held = Promise.withResolvers<Response>();

      request.signal.addEventListener('abort', () => {
        held.reject(request.signal.reason);
      });

      onHeld();

      return held.promise;
    }

    if (request.headers.get(MOVE_PART_HEADER) !== '0') {
      return forward();
    }

    const buffer = await request.arrayBuffer();

    const sent = new Uint8Array(buffer);

    const endFrame = encodeJsonFrame(MOVE_FRAMES.end, {});
    const beforeEnd = sent.subarray(0, sent.length - endFrame.length);

    invariant(
      Buffer.from(sent.subarray(beforeEnd.length)).equals(endFrame),
      'the first part of a small move ends with its END frame',
    );

    return forward(
      new Request(request.url, {
        method: 'POST',
        headers: request.headers,
        body: beforeEnd,
        signal: request.signal,
      }),
    );
  };
}
