import type { FileHandle } from 'node:fs/promises';

// Writes `length` bytes from the buffer's start at `position`, looping over short writes.
export async function writeFully(
  file: FileHandle,
  buffer: Uint8Array,
  length: number,
  position: number,
): Promise<void> {
  let done = 0;

  while (done < length) {
    const result = await file.write(buffer, done, length - done, position + done);

    done += result.bytesWritten;
  }
}
