import type { FileHandle } from 'node:fs/promises';
import { readLibc } from '../../platform/process/read-libc';
import { DELTA_MAX_RECORD_BYTES } from './constants';
import { writeFully } from './write-fully';

// Linux's fallocate(2) flags: free the range's blocks and keep the file's length.
const FALLOC_FL_KEEP_SIZE = 0x01;
const FALLOC_FL_PUNCH_HOLE = 0x02;
const ZERO_RECORD = Buffer.alloc(DELTA_MAX_RECORD_BYTES);

// Punches a hole over a range of 1 MiB at most, and writes zeros where the filesystem cannot punch one
export async function punchHole(file: FileHandle, offset: number, length: number): Promise<void> {
  const libc = readLibc();

  const result =
    libc === null
      ? -1
      : libc.fallocate(file.fd, FALLOC_FL_PUNCH_HOLE | FALLOC_FL_KEEP_SIZE, offset, length);

  if (result !== 0) {
    await writeFully(file, ZERO_RECORD, length, offset);
  }
}
