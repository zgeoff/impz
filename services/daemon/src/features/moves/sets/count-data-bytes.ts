import { open } from 'node:fs/promises';
import { readDataBlocks } from '../../../vm/storage/read-data-blocks';

export const DATA_BLOCK_BYTES = 1024 * 1024;

// The bytes of the file's data blocks, which a move carries; its holes count for nothing.
export async function countDataBytes(path: string): Promise<number> {
  const handle = await open(path, 'r');

  try {
    const stat = await handle.stat();

    const size = stat.size;
    let bytes = 0;

    for (const block of readDataBlocks({ fd: handle.fd, size, blockBytes: DATA_BLOCK_BYTES })) {
      bytes += Math.min(DATA_BLOCK_BYTES, size - block * DATA_BLOCK_BYTES);
    }

    return bytes;
  } finally {
    await handle.close();
  }
}
