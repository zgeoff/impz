import { MOVE_BLOCK_BYTES } from './move-frames';

// A fetch counts each 1 MiB block that a file touches as whole, so the room of a file that holds
// this many bytes is the bytes rounded up to a block.
export function roundToBlocks(bytes: number): number {
  return Math.ceil(bytes / MOVE_BLOCK_BYTES) * MOVE_BLOCK_BYTES;
}
