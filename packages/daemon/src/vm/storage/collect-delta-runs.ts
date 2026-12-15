import { DELTA_RUN_ALIGN_BYTES } from './constants';
import type { DeltaRecord } from './types';

const ZERO_RUN = Buffer.alloc(DELTA_RUN_ALIGN_BYTES);

// The runs of whole 16 KiB in which `wanted` differs from `present`, as records relative to the
// buffers' start: data where any byte is data, zeros where all are. `length` is a multiple of 4 KiB,
// so the last run may end short of 16 KiB.
export function collectDeltaRuns(
  wanted: Uint8Array,
  present: Uint8Array,
  length: number,
): DeltaRecord[] {
  const runs: DeltaRecord[] = [];

  for (let start = 0; start < length; start += DELTA_RUN_ALIGN_BYTES) {
    const end = Math.min(start + DELTA_RUN_ALIGN_BYTES, length);
    const unit = wanted.subarray(start, end);

    if (Buffer.compare(unit, present.subarray(start, end)) === 0) {
      continue;
    }

    const kind = Buffer.compare(unit, ZERO_RUN.subarray(0, end - start)) === 0 ? 'zero' : 'data';
    const last = runs.at(-1);

    if (last?.kind === kind && last.offset + last.length === start) {
      runs[runs.length - 1] = { ...last, length: last.length + end - start };
    } else {
      runs.push({ offset: start, length: end - start, kind });
    }
  }

  return runs;
}
