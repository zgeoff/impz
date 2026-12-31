import { open } from 'node:fs/promises';
import { writeFully } from './write-fully';

// Writes the bytes to a new file as they come, and leaves them on the disk
export async function writeStreamFile(
  bytes: AsyncIterable<Uint8Array>,
  path: string,
): Promise<void> {
  const file = await open(path, 'w');

  try {
    let position = 0;

    for await (const chunk of bytes) {
      await writeFully(file, chunk, chunk.byteLength, position);

      position += chunk.byteLength;
    }

    await file.sync();
  } finally {
    await file.close();
  }
}
