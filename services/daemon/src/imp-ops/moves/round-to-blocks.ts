import { DATA_BLOCK_BYTES } from '../../features/moves/sets/count-data-bytes';

// A fetch counts each 1 MiB block that a file touches as whole, so the room of a file that holds
// this many bytes is the bytes rounded up to a block.
export function roundToBlocks(bytes: number): number {
  return Math.ceil(bytes / DATA_BLOCK_BYTES) * DATA_BLOCK_BYTES;
}
