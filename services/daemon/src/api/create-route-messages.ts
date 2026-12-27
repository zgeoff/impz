type Frame = string | Uint8Array;

interface Queue {
  readonly frames: Frame[];
  available: PromiseWithResolvers<void>;
  writable: PromiseWithResolvers<void>;
  size: number;
  closed: boolean;
}

export function createRouteMessages() {
  const queue: Queue = {
    frames: [],
    available: Promise.withResolvers<void>(),
    writable: Promise.withResolvers<void>(),
    size: 0,
    closed: false,
  };

  return {
    messages: readFrames(queue),
    readBytes: () => queue.size,
    isFull: () => isFull(queue),
    send: (frame: Frame): Promise<void> => {
      if (queue.closed) {
        return Promise.reject(new Error('socket closed'));
      }

      if (isFull(queue)) {
        return Promise.reject(new Error('socket queue full'));
      }

      const copy = typeof frame === 'string' ? frame : Uint8Array.from(frame);

      queue.frames.push(copy);

      queue.size += frameSize(frame);

      queue.available.resolve();

      queue.available = Promise.withResolvers<void>();

      return isFull(queue) ? queue.writable.promise : Promise.resolve();
    },
    close: (finish: 'discard' | 'deliver' = 'discard') => {
      queue.closed = true;

      if (finish === 'discard') {
        queue.frames.length = 0;
        queue.size = 0;
      }

      queue.available.resolve();
      queue.writable.resolve();
    },
  };
}

async function* readFrames(queue: Queue): AsyncGenerator<Frame, void> {
  while (!queue.closed || queue.frames.length > 0) {
    const frame = queue.frames.shift();

    if (frame === undefined) {
      await queue.available.promise;

      continue;
    }

    queue.size -= frameSize(frame);

    if (!isFull(queue)) {
      queue.writable.resolve();

      queue.writable = Promise.withResolvers<void>();
    }

    yield frame;
  }
}

function frameSize(frame: Frame): number {
  return typeof frame === 'string' ? Buffer.byteLength(frame) : frame.byteLength;
}

// A sender yields once a MiB of its frames is waiting at the other end.
const HIGH_WATER_BYTES = 1024 ** 2;

// Empty frames still occupy queue entries.
const HIGH_WATER_FRAMES = 1024;

function isFull(queue: Queue): boolean {
  return queue.size >= HIGH_WATER_BYTES || queue.frames.length >= HIGH_WATER_FRAMES;
}
