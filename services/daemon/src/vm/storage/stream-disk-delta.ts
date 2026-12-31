import { open } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { collectDeltaRuns } from './collect-delta-runs';
import {
  DELTA_HEADER_BYTES,
  DELTA_KIND_DATA,
  DELTA_KIND_ZERO,
  DELTA_MAX_RECORD_BYTES,
} from './constants';
import { readDataBlocks } from './read-data-blocks';
import { readFully } from './read-fully';
import { roundToPages } from './round-to-pages';
import type { DeltaRecord } from './types';

// The delta from `base`, or an empty disk, to `current`, with the records of up to 1 MiB of disk at
// a time. Two reads of the same bytes give the same delta, whatever holes either file has.
export async function* streamDiskDelta(
  base: string | null,
  current: string,
): AsyncGenerator<Uint8Array, void, undefined> {
  const files: { current?: FileHandle; base?: FileHandle | undefined } = {};
  const wanted = Buffer.alloc(DELTA_MAX_RECORD_BYTES);
  const present = Buffer.alloc(DELTA_MAX_RECORD_BYTES);

  try {
    files.current = await open(current, 'r');

    files.base = base === null ? undefined : await open(base, 'r');

    const currentStats = await files.current.stat();

    // an imp's disk is a whole number of MiB; a shorter tail reads as zeros up to its last page
    const size = roundToPages(currentStats.size);

    const baseStats = await files.base?.stat();

    const compared = Math.min(baseStats?.size ?? 0, size);

    for (const block of listBlocks(files.current, files.base, size, compared)) {
      const offset = block * DELTA_MAX_RECORD_BYTES;
      const length = Math.min(DELTA_MAX_RECORD_BYTES, size - offset);

      wanted.fill(0);
      present.fill(0);

      await readFully(files.current, wanted, length, offset);

      if (files.base !== undefined && offset < compared) {
        await readFully(files.base, present, Math.min(length, compared - offset), offset);
      }

      const runs = collectDeltaRuns(wanted, present, length);

      if (runs.length > 0) {
        yield encodeRecords(runs, wanted, offset);
      }
    }
  } finally {
    await files.current?.close();
    await files.base?.close();
  }
}

// the blocks that hold data in either file
function listBlocks(
  current: FileHandle,
  base: FileHandle | undefined,
  size: number,
  compared: number,
): number[] {
  const blockBytes = DELTA_MAX_RECORD_BYTES;
  const own = readDataBlocks({ fd: current.fd, size, blockBytes });

  const present =
    base === undefined ? [] : readDataBlocks({ fd: base.fd, size: compared, blockBytes });

  return [...new Set([...own, ...present])].toSorted((left, right) => left - right);
}

function encodeRecords(runs: readonly DeltaRecord[], block: Buffer, offset: number): Buffer {
  const parts = runs.flatMap((run) => {
    const header = Buffer.alloc(DELTA_HEADER_BYTES);
    const kind = run.kind === 'data' ? DELTA_KIND_DATA : DELTA_KIND_ZERO;

    header.writeBigUInt64LE(BigInt(offset + run.offset), 0);
    header.writeUInt32LE(run.length, 8);
    header.writeUInt8(kind, 12);

    return run.kind === 'data'
      ? [header, block.subarray(run.offset, run.offset + run.length)]
      : [header];
  });

  // a copy, because the block's buffer holds the next block by the time that a reader is done
  return Buffer.concat(parts);
}
