import {
  DELTA_HEADER_BYTES,
  DELTA_KIND_DATA,
  DELTA_KIND_ZERO,
  DELTA_MAX_RECORD_BYTES,
  DELTA_PAGE_BYTES,
} from './constants';
import type { DeltaRecord } from './types';

const PAGE = BigInt(DELTA_PAGE_BYTES);

// The record that a header holds, or why it is not one. Every check runs on the header's integers
// before any converts to a number: the record is 4 KiB aligned, 4 KiB to 1 MiB long, starts at or
// past the end of the one before it, and ends within the disk.
export function parseDeltaRecord(
  header: Uint8Array,
  previousEnd: number,
  diskBytes: number,
): { readonly record: DeltaRecord } | { readonly refusal: string } {
  if (header.byteLength !== DELTA_HEADER_BYTES) {
    return { refusal: 'the delta ends inside a record header' };
  }

  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);

  const offset = view.getBigUint64(0, true);
  const length = view.getUint32(8, true);
  const kind = view.getUint8(12);

  if (kind !== DELTA_KIND_DATA && kind !== DELTA_KIND_ZERO) {
    return { refusal: `a delta record has kind ${String(kind)}` };
  }

  if (offset % PAGE !== 0n || length % DELTA_PAGE_BYTES !== 0) {
    return { refusal: `the delta record at ${String(offset)} is not 4 KiB aligned` };
  }

  if (length < DELTA_PAGE_BYTES || length > DELTA_MAX_RECORD_BYTES) {
    return { refusal: `the delta record at ${String(offset)} is ${String(length)} bytes long` };
  }

  if (offset < BigInt(previousEnd)) {
    return {
      refusal: `the delta record at ${String(offset)} starts before the end of the one before it`,
    };
  }

  if (offset + BigInt(length) > BigInt(diskBytes)) {
    return {
      refusal: `the delta record at ${String(offset)} ends past the disk's ${String(diskBytes)} bytes`,
    };
  }

  return {
    record: { offset: Number(offset), length, kind: kind === DELTA_KIND_DATA ? 'data' : 'zero' },
  };
}
