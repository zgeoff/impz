import { formatBytes } from '@impz/shared';
import { ImpdError } from './impd-error';

export function buildDiskTooSmallError(diskBytes: number, floorBytes: number, why: string) {
  return new ImpdError('BAD_REQUEST', {
    message: `a disk of ${formatBytes(diskBytes)} is smaller than ${why} (${formatBytes(floorBytes)})`,
  });
}
