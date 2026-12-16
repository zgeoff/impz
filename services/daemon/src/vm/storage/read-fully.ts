import type { FileHandle } from 'node:fs/promises';

// Reads `length` bytes at `position` into the buffer's start, looping over short reads. Answers the
// bytes read, which fall short of `length` only at the file's end.
export async function readFully(
  file: FileHandle,
  buffer: Uint8Array,
  length: number,
  position: number,
): Promise<number> {
  let done = 0;

  while (done < length) {
    const result = await file.read(buffer, done, length - done, position + done);

    if (result.bytesRead === 0) {
      break;
    }

    done += result.bytesRead;
  }

  return done;
}
