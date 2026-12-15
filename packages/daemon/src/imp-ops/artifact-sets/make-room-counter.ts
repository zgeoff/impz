import { DATA_BLOCK_BYTES } from '../moves/count-data-bytes';
import { ArtifactSetError } from './artifact-set-error';

export interface RoomWrite {
  readonly file: string;
  readonly offset: number;
  readonly length: number;
}

// Counts each 1 MiB block of a file that any write touches as whole, as the sender sizes its ticket,
// so no filesystem record or block allocates past the count. Refuses the write that takes the
// count past the room. With no room named, it counts nothing.
export function makeRoomCounter(
  name: string,
  roomBytes: number | null,
): (write: Readonly<RoomWrite>) => void {
  const touched = new Set<string>();

  return (write) => {
    if (roomBytes === null || write.length === 0) {
      return;
    }

    const first = Math.floor(write.offset / DATA_BLOCK_BYTES);
    const last = Math.floor((write.offset + write.length - 1) / DATA_BLOCK_BYTES);

    for (let block = first; block <= last; block += 1) {
      touched.add(`${write.file}:${String(block)}`);
    }

    if (touched.size * DATA_BLOCK_BYTES > roomBytes) {
      throw new ArtifactSetError(
        'SET_INVALID',
        `set ${name} holds more data than the ${String(roomBytes)} bytes of room its fetch holds`,
      );
    }
  };
}
