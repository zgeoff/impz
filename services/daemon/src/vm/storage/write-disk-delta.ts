import { open } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { collectDeltaRuns } from './collect-delta-runs';
import {
  DELTA_HEADER_BYTES,
  DELTA_KIND_DATA,
  DELTA_KIND_ZERO,
  DELTA_MAX_RECORD_BYTES,
  DELTA_PAGE_BYTES,
} from './constants';
import { readDataBlocks } from './read-data-blocks';
import { readFully } from './read-fully';
import type { DeltaRecord } from './types';
import { writeFully } from './write-fully';

// Writes the delta from `base`, or an empty disk, to `current`, in 1 MiB blocks that hold data in
// either file, awaiting `beforeRecords` with a block's record bytes and the length so far before it
// writes them. Answers the delta's length and the disk's length.
export async function writeDiskDelta(
  base: string | null,
  current: string,
  target: string,
  beforeRecords: (recordBytes: number, writtenBytes: number) => Promise<void> = () =>
    Promise.resolve(),
): Promise<{ readonly deltaBytes: number; readonly diskBytes: number }> {
  const files: { current?: FileHandle; base?: FileHandle | undefined; target?: FileHandle } = {};
  const wanted = Buffer.alloc(DELTA_MAX_RECORD_BYTES);
  const present = Buffer.alloc(DELTA_MAX_RECORD_BYTES);
  const header = Buffer.alloc(DELTA_HEADER_BYTES);

  try {
    files.current = await open(current, 'r');

    files.base = base === null ? undefined : await open(base, 'r');

    files.target = await open(target, 'w');

    const currentStats = await files.current.stat();

    // an imp's disk is a whole number of MiB; a shorter tail reads as zeros up to its last page
    const size = roundToPages(currentStats.size);
    const baseStats = files.base === undefined ? undefined : await files.base.stat();
    const baseSize = baseStats?.size ?? 0;
    const compared = Math.min(baseSize, size);

    const baseBlocks =
      files.base === undefined
        ? []
        : readDataBlocks({ fd: files.base.fd, size: compared, blockBytes: DELTA_MAX_RECORD_BYTES });

    const blocks = new Set([
      ...readDataBlocks({ fd: files.current.fd, size, blockBytes: DELTA_MAX_RECORD_BYTES }),
      ...baseBlocks,
    ]);

    let written = 0;

    for (const block of [...blocks].toSorted((left, right) => left - right)) {
      const offset = block * DELTA_MAX_RECORD_BYTES;
      const length = Math.min(DELTA_MAX_RECORD_BYTES, size - offset);

      wanted.fill(0);
      present.fill(0);

      await readFully(files.current, wanted, length, offset);

      if (files.base !== undefined && offset < compared) {
        await readFully(files.base, present, Math.min(length, compared - offset), offset);
      }

      const runs = collectDeltaRuns(wanted, present, length);
      const recordBytes = sumRecordBytes(runs);

      if (recordBytes > 0) {
        await beforeRecords(recordBytes, written);
      }

      for (const run of runs) {
        header.writeBigUInt64LE(BigInt(offset + run.offset), 0);
        header.writeUInt32LE(run.length, 8);

        const kind = run.kind === 'data' ? DELTA_KIND_DATA : DELTA_KIND_ZERO;

        header.writeUInt8(kind, 12);

        await writeFully(files.target, header, DELTA_HEADER_BYTES, written);

        written += DELTA_HEADER_BYTES;

        if (run.kind === 'data') {
          await writeFully(
            files.target,
            wanted.subarray(run.offset, run.offset + run.length),
            run.length,
            written,
          );

          written += run.length;
        }
      }
    }

    await files.target.sync();

    return { deltaBytes: written, diskBytes: size };
  } finally {
    await files.current?.close();
    await files.base?.close();
    await files.target?.close();
  }
}

function roundToPages(bytes: number): number {
  return Math.ceil(bytes / DELTA_PAGE_BYTES) * DELTA_PAGE_BYTES;
}

function sumRecordBytes(runs: readonly DeltaRecord[]): number {
  return runs.reduce(
    (sum, run) => sum + DELTA_HEADER_BYTES + (run.kind === 'data' ? run.length : 0),
    0,
  );
}
