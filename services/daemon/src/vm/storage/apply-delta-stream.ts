import { constants, open } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { DELTA_HEADER_BYTES } from './constants';
import { createByteReader } from './create-byte-reader';
import { DiskDeltaError } from './disk-delta-error';
import { parseDeltaRecord } from './parse-delta-record';
import { punchHole } from './punch-hole';
import { roundToPages } from './round-to-pages';
import { writeFully } from './write-fully';

interface ApplyDeltaStreamOptions {
  readonly delta: AsyncIterable<Uint8Array>;
  readonly target: string;
  readonly diskBytes: number;
}

// Applies each record of the delta to the target as the bytes come, and leaves the target at the
// disk's length. A target that isn't there starts as zeros. A record that fails a check of the format
// throws before anything of it is written. Answers the bytes of data written.
export async function applyDeltaStream(
  options: Readonly<ApplyDeltaStreamOptions>,
): Promise<number> {
  const reader = createByteReader(options.delta);

  // a delta holds whole pages, so the last one of an uneven disk ends past the disk
  const pagedBytes = roundToPages(options.diskBytes);

  const target = await open(options.target, constants.O_RDWR | constants.O_CREAT);

  try {
    await target.truncate(pagedBytes);

    const written = await applyRecords(reader, target, pagedBytes);

    if (pagedBytes !== options.diskBytes) {
      await target.truncate(options.diskBytes);
    }

    await target.sync();

    return written;
  } finally {
    await target.close();
    await reader.close();
  }
}

async function applyRecords(
  reader: ReturnType<typeof createByteReader>,
  target: FileHandle,
  diskBytes: number,
): Promise<number> {
  let previousEnd = 0;
  let written = 0;

  for (;;) {
    const header = await reader.read(DELTA_HEADER_BYTES);

    if (header.byteLength === 0) {
      return written;
    }

    const parsed = parseDeltaRecord(header, previousEnd, diskBytes);

    if ('refusal' in parsed) {
      throw new DiskDeltaError(parsed.refusal);
    }

    const record = parsed.record;

    if (record.kind === 'data') {
      const data = await reader.read(record.length);

      if (data.byteLength !== record.length) {
        throw new DiskDeltaError(`the delta ends inside the record at ${String(record.offset)}`);
      }

      await writeFully(target, data, record.length, record.offset);

      written += record.length;
    } else {
      await punchHole(target, record.offset, record.length);
    }

    previousEnd = record.offset + record.length;
  }
}
