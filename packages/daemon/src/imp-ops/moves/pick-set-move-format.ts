import type { MoveFormat, MoveOpen } from '@impz/api';
import { roundToBlocks } from './round-to-blocks';

interface PickedFormat {
  readonly format: MoveFormat;

  // the room the move takes here, before any system drive
  readonly bytes: number;
  readonly streamBytes: number | null;
}

// The form of the disk that a receiver takes: a `zfs send` stream when it can receive one and the
// sender offers one, else the disk file. A stream takes the room of its bound, beside the memory
// that the move's bytes count. Null when the sender offers no form this host takes.
export function pickSetMoveFormat(
  isStreamReceivable: boolean,
  input: Readonly<Pick<MoveOpen, 'bytes' | 'formats' | 'streamBytes' | 'warm'>>,
): PickedFormat | null {
  if (
    isStreamReceivable &&
    input.formats.includes('zfs-stream') &&
    input.streamBytes !== undefined
  ) {
    const memoryBytes =
      input.warm === undefined
        ? 0
        : roundToBlocks(input.warm.vmstateBytes) + roundToBlocks(input.warm.memDataBytes);

    return {
      format: 'zfs-stream',
      bytes: input.streamBytes + memoryBytes,
      streamBytes: input.streamBytes,
    };
  }

  if (!input.formats.includes('disk')) {
    return null;
  }

  return { format: 'disk', bytes: input.bytes, streamBytes: null };
}
