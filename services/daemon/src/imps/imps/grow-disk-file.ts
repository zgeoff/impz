import { statSync } from 'node:fs';
import { formatBytes } from '@impz/shared';
import { toTagged } from '@zgeoff/std';
import type { DiskOperations } from '../../core/drivers/disk/types';
import type { ImpID } from '../../core/tables/types';
import { ImpdError } from '../../platform/errors/impd-error';
import type { CommandRunner } from '../../platform/process/command-runner';
import { runChecked } from '../../platform/process/run-checked';

export const MIB = 1024 * 1024;

export async function growDiskFile(
  disk: Pick<DiskOperations, 'growDisk' | 'readDiskBytes'>,
  id: string,
  diskBytes: number,
): Promise<number> {
  const imp = toTagged<ImpID>(id);

  await disk.growDisk(imp, diskBytes);

  const size = await disk.readDiskBytes(imp);

  if (size === null) {
    throw new Error(`the disk of ${id} disappeared after growth`);
  }

  return size;
}

export async function growFilesystem(disk: string, run: CommandRunner): Promise<boolean> {
  const header = await runChecked(['dumpe2fs', '-h', disk], {}, run);

  const state = /^Filesystem state:\s+(?<state>.+)$/mu.exec(header)?.groups?.['state']?.trim();
  const features = /^Filesystem features:\s+(?<features>.+)$/mu.exec(header)?.groups?.['features'];

  if (state !== 'clean' || features === undefined || features.includes('needs_recovery')) {
    return false;
  }

  await runChecked(['resize2fs', '-f', disk], {}, run);

  return true;
}

export function readFileBytes(path: string): number {
  return statSync(path).size;
}

export function buildDiskTooSmallError(diskBytes: number, floorBytes: number, why: string) {
  return new ImpdError('BAD_REQUEST', {
    message: `a disk of ${formatBytes(diskBytes)} is smaller than ${why} (${formatBytes(floorBytes)})`,
  });
}
