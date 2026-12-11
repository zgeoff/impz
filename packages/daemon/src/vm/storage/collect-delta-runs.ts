import { DELTA_PAGE_BYTES } from './constants';
import type { DeltaRecord } from './types';

const ZERO_PAGE = Buffer.alloc(DELTA_PAGE_BYTES);

// The runs of 4 KiB pages in which `wanted` differs from `present`, as records relative to the
// buffers' start: each run of changed pages that hold data is a data record, and each run of pages
// that changed to all zeros is a zero record. The buffers hold `length` bytes, a multiple of 4 KiB.
export function collectDeltaRuns(
  wanted: Uint8Array,
  present: Uint8Array,
  length: number,
): DeltaRecord[] {
  const runs: DeltaRecord[] = [];

  for (let start = 0; start < length; start += DELTA_PAGE_BYTES) {
    const end = start + DELTA_PAGE_BYTES;
    const page = wanted.subarray(start, end);

    if (Buffer.compare(page, present.subarray(start, end)) === 0) {
      continue;
    }

    const kind = Buffer.compare(page, ZERO_PAGE) === 0 ? 'zero' : 'data';
    const last = runs.at(-1);

    if (last?.kind === kind && last.offset + last.length === start) {
      runs[runs.length - 1] = { ...last, length: last.length + DELTA_PAGE_BYTES };
    } else {
      runs.push({ offset: start, length: DELTA_PAGE_BYTES, kind });
    }
  }

  return runs;
}
