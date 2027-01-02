import { buildRefused } from '../tables/refused';
import type { Refused } from '../tables/refused';

export function buildDiskFullRefusal(
  availableBytes: number,
  reserveBytes: number,
  requestedBytes: number,
): Refused {
  return buildRefused(
    'DISK_FULL',
    `not enough free disk: ${formatGib(availableBytes)} free, ${formatGib(requestedBytes)} wanted, and ${formatGib(reserveBytes)} is held in reserve (IMP_DISK_RESERVE_GIB)`,
    { availableBytes, reserveBytes, requestedBytes },
  );
}

const GIB = 1024 ** 3;

function formatGib(bytes: number): string {
  return `${(bytes / GIB).toFixed(1)} GiB`;
}
