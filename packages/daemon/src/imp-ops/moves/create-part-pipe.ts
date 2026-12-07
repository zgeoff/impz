import type { Clock } from '@zgeoff/std';
import { systemClock } from '@zgeoff/std';

// A part is held whole in memory on each side, so its hash is known before any of it is used. A
// 4 GiB stream took 41.7 s in 4 MiB parts, 43.3 s in 16 MiB parts and 43.2 s in 64 MiB parts, so
// the smallest size within 5% of the fastest is used.
export const MOVE_PART_BYTES = 4 * 1024 * 1024;
export const PART_WAIT_MS = 60_000;

export interface PartPipe {
  readonly stream: ReadableStream<Uint8Array>;
  readonly push: (body: Uint8Array) => Promise<void>;
  readonly end: () => void;
  readonly fail: (error: Error) => void;
}

interface Part {
  readonly bytes: Uint8Array;
  readonly consumed: PromiseWithResolvers<void>;
}

export function createPartPipe(
  waitMs = PART_WAIT_MS,
  timer: Pick<Clock, 'now' | 'schedule'> = systemClock,
): PartPipe {
  const parts: Part[] = [];

  const state: {
    isEnded: boolean;
    error: Error | null;
    waiter: PromiseWithResolvers<void> | null;
  } = {
    isEnded: false,
    error: null,
    waiter: null,
  };

  const wake = (): void => {
    state.waiter?.resolve();
    state.waiter = null;
  };

  const waitForPart = async (): Promise<Part | null> => {
    const deadline = timer.now() + waitMs;

    while (parts.length === 0) {
      if (state.error !== null) {
        throw state.error;
      }

      if (state.isEnded) {
        return null;
      }

      if (timer.now() > deadline) {
        throw new Error('the next part of the move stream did not come');
      }

      const waiter = Promise.withResolvers<void>();

      state.waiter = waiter;

      const cancel = timer.schedule(
        () => {
          waiter.resolve();
        },
        Math.max(0, deadline - timer.now()),
      );

      await waiter.promise;

      cancel();
    }

    return parts[0] ?? null;
  };

  const stream = new ReadableStream<Uint8Array>({
    pull: async (controller) => {
      for (;;) {
        const part = await waitForPart();

        if (part === null) {
          controller.close();

          return;
        }

        controller.enqueue(part.bytes);
        parts.shift();
        part.consumed.resolve();

        return;
      }
    },
  });

  return {
    stream,
    push: (body) => {
      if (state.error !== null) {
        return Promise.reject(state.error);
      }

      const part: Part = { bytes: body, consumed: Promise.withResolvers<void>() };

      parts.push(part);

      wake();

      return part.consumed.promise;
    },
    end: () => {
      state.isEnded = true;

      wake();
    },
    fail: (error) => {
      state.error = error;

      for (const part of parts.splice(0)) {
        part.consumed.reject(error);
      }

      wake();
    },
  };
}

interface ChunkSource {
  readonly readNext: () => Promise<Uint8Array | null>;
  readonly putBack: (chunk: Uint8Array) => void;
}

function createChunkSource(
  frames: Readonly<AsyncGenerator<Uint8Array, void, undefined>>,
): ChunkSource {
  const state: { pending: Uint8Array | null } = { pending: null };

  return {
    readNext: async () => {
      if (state.pending !== null) {
        const pending = state.pending;

        state.pending = null;

        return pending;
      }

      const next = await frames.next();

      if (next.done === true) {
        return null;
      }

      return next.value;
    },
    putBack: (chunk) => {
      state.pending = chunk;
    },
  };
}

export async function sendInParts(
  frames: Readonly<AsyncGenerator<Uint8Array, void, undefined>>,
  post: (part: number, body: Uint8Array<ArrayBuffer>) => Promise<void>,
  partBytes = MOVE_PART_BYTES,
): Promise<number> {
  try {
    return await sendEachPart(createChunkSource(frames), post, partBytes);
  } finally {
    // A failed post leaves the frames part-read, and only returning the
    // generator closes their files.
    await frames.return();
  }
}

async function sendEachPart(
  source: ChunkSource,
  post: (part: number, body: Uint8Array<ArrayBuffer>) => Promise<void>,
  partBytes: number,
): Promise<number> {
  let part = 0;

  for (;;) {
    const next = await source.readNext();

    if (next === null) {
      return part;
    }

    source.putBack(next);

    const body = await readPart(source, partBytes);

    await post(part, body);

    part += 1;
  }
}

// the next frames bytes, whole, up to the part size
async function readPart(source: ChunkSource, partBytes: number): Promise<Uint8Array<ArrayBuffer>> {
  const chunks: Uint8Array[] = [];
  let held = 0;

  while (held < partBytes) {
    const chunk = await source.readNext();

    if (chunk === null) {
      break;
    }

    const room = partBytes - held;

    if (chunk.length > room) {
      source.putBack(chunk.subarray(room));
      chunks.push(chunk.subarray(0, room));

      held = partBytes;
    } else {
      chunks.push(chunk);

      held += chunk.length;
    }
  }

  return Buffer.concat(chunks);
}
