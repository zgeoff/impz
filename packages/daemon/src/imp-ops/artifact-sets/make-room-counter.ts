import { ArtifactSetError } from './artifact-set-error';

// Counts the bytes a fetch writes as data, and refuses the write that would pass the room its
// caller named. With no room named, the fetch holds what its layers declare and counts nothing.
export function makeRoomCounter(name: string, roomBytes: number | null): (bytes: number) => void {
  const written = { bytes: 0 };

  return (bytes) => {
    written.bytes += bytes;

    if (roomBytes !== null && written.bytes > roomBytes) {
      throw new ArtifactSetError(
        'SET_INVALID',
        `set ${name} holds more data than the ${String(roomBytes)} bytes of room its fetch holds`,
      );
    }
  };
}
