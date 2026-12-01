import invariant from 'tiny-invariant';
import { MOVE_FRAMES, encodeJsonFrame } from '../../imp-ops/moves/move-frames';
import { MOVE_FINISH_HEADER, MOVE_PART_HEADER } from '../../imp-ops/moves/move-header';
import type { FetchHook } from './create-move-hosts';

// Sends the target the whole first part but its END frame, then holds the stream open, so the
// target stays in its receive with the imp and its leases staged and no receipt written. The
// held request ends when the source aborts it.
export function makeStubHeldMoveEnd(onHeld: () => void): FetchHook {
  return async (request, forward) => {
    const isFirstPart =
      request.url.endsWith('/move/receive') &&
      request.headers.get(MOVE_FINISH_HEADER) === null &&
      request.headers.get(MOVE_PART_HEADER) === '0';

    if (!isFirstPart) {
      return forward();
    }

    const body = await request.arrayBuffer();

    const sent = new Uint8Array(body);

    const endFrame = encodeJsonFrame(MOVE_FRAMES.end, {});
    const beforeEnd = sent.subarray(0, sent.length - endFrame.length);

    invariant(
      Buffer.from(sent.subarray(beforeEnd.length)).equals(endFrame),
      'the first part of a small move ends with its END frame',
    );

    const held = new ReadableStream<Uint8Array>({
      start: (controller) => {
        controller.enqueue(beforeEnd);

        request.signal.addEventListener('abort', () => {
          controller.error(request.signal.reason);
        });
      },
    });

    onHeld();

    return forward(
      new Request(request.url, {
        method: 'POST',
        headers: request.headers,
        body: held,
        signal: request.signal,
      }),
    );
  };
}
