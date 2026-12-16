import { open } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { readLibc } from '../../platform/process/read-libc';
import { DELTA_HEADER_BYTES, DELTA_MAX_RECORD_BYTES } from './constants';
import { DiskDeltaError } from './disk-delta-error';
import { parseDeltaRecord } from './parse-delta-record';
import { readFully } from './read-fully';
import { writeFully } from './write-fully';

interface ApplyDiskDeltaOptions {
  readonly delta: string;
  readonly target: string;
  readonly diskBytes: number;
}

// Sets the target's length to the disk's, then applies each record of the delta in order through
// one handle. A record that fails a check of the format throws before anything of it is written;
// the records before it stay written. Answers the bytes of data written.
export async function applyDiskDelta(options: Readonly<ApplyDiskDeltaOptions>): Promise<number> {
  const files: { delta?: FileHandle; target?: FileHandle } = {};
  const header = Buffer.alloc(DELTA_HEADER_BYTES);
  const data = Buffer.alloc(DELTA_MAX_RECORD_BYTES);

  try {
    files.delta = await open(options.delta, 'r');
    files.target = await open(options.target, 'r+');

    await files.target.truncate(options.diskBytes);

    let position = 0;
    let previousEnd = 0;
    let written = 0;

    for (;;) {
      const headerBytes = await readFully(files.delta, header, DELTA_HEADER_BYTES, position);

      if (headerBytes === 0) {
        break;
      }

      const parsed = parseDeltaRecord(
        header.subarray(0, headerBytes),
        previousEnd,
        options.diskBytes,
      );

      if ('refusal' in parsed) {
        throw new DiskDeltaError(parsed.refusal);
      }

      const record = parsed.record;

      position += DELTA_HEADER_BYTES;

      if (record.kind === 'data') {
        const read = await readFully(files.delta, data, record.length, position);

        if (read !== record.length) {
          throw new DiskDeltaError(`the delta ends inside the record at ${String(record.offset)}`);
        }

        await writeFully(files.target, data, record.length, record.offset);

        position += record.length;
        written += record.length;
      } else {
        await punchHole(files.target, record.offset, record.length);
      }

      previousEnd = record.offset + record.length;
    }

    await files.target.sync();

    return written;
  } finally {
    await files.delta?.close();
    await files.target?.close();
  }
}

// Linux's fallocate(2) flags: free the range's blocks and keep the file's length.
const FALLOC_FL_KEEP_SIZE = 0x01;
const FALLOC_FL_PUNCH_HOLE = 0x02;
const ZERO_RECORD = Buffer.alloc(DELTA_MAX_RECORD_BYTES);

// Punches a hole over the range, and writes zeros where the filesystem cannot punch one
async function punchHole(file: FileHandle, offset: number, length: number): Promise<void> {
  const libc = readLibc();

  const result =
    libc === null
      ? -1
      : libc.fallocate(file.fd, FALLOC_FL_PUNCH_HOLE | FALLOC_FL_KEEP_SIZE, offset, length);

  if (result !== 0) {
    await writeFully(file, ZERO_RECORD, length, offset);
  }
}
