import { formatBytes } from '@impz/shared';
import { buildRefused } from '../tables/refused';
import type { Refused } from '../tables/refused';

export function buildDiskTooSmallRefusal(
  diskBytes: number,
  floorBytes: number,
  why: string,
): Refused {
  return buildRefused(
    'BAD_REQUEST',
    `a disk of ${formatBytes(diskBytes)} is smaller than ${why} (${formatBytes(floorBytes)})`,
  );
}
