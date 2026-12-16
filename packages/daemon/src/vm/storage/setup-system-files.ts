import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { GuestArch } from '@impz/api';
import { requireGuestArch } from '../../platform/arch/require-guest-arch';
import { writeCopyDurably } from '../../platform/process/write-file-durably';
import type { VmConfig } from '../vm-config';
import { buildSystemDrivePath } from './build-imp-paths';
import { parseKernelArch } from './parse-kernel-arch';
import { readDriveArch } from './read-drive-arch';
import { deriveFileSha256, readKernelInfo } from './system-file-info';
import type { SystemFileInfo } from './system-file-info';
import type { SpawnUnsquashfs } from './types';

export interface SystemFiles {
  // the architecture of the kernel and the drive, which impd has checked against the host's
  readonly arch: GuestArch;
  readonly kernelPath: string;
  readonly systemDrivePath: string;
  readonly info: SystemFileInfo;
}

export async function setupSystemFiles(
  spawn: SpawnUnsquashfs,
  config: Pick<
    VmConfig,
    'dataDir' | 'guestArch' | 'kernelPath' | 'kernelSource' | 'systemDriveSource'
  >,
): Promise<SystemFiles> {
  const kernelSource = config.kernelSource ?? config.kernelPath;

  if (!existsSync(kernelSource)) {
    const missing = config.kernelSource === null ? ' and no source is configured' : '';

    throw new Error(`${kernelSource} does not exist${missing}`);
  }

  const kernel = readFileSync(kernelSource);
  const guestKernel = readKernelInfo(kernel);

  // a header that names no architecture passes: only a known mismatch refuses the boot
  const kernelArch = parseKernelArch(kernel);

  if (kernelArch !== null) {
    requireGuestArch(`kernel ${kernelSource}`, kernelArch, config.guestArch);
  }

  // the copy renames over the old kernel, so a VM that has it open keeps the old inode
  if (config.kernelSource !== null && !probeContent(config.kernelPath, kernel)) {
    writeCopy(config.kernelSource, config.kernelPath);
  }

  if (!existsSync(config.systemDriveSource)) {
    throw new Error(`${config.systemDriveSource} does not exist`);
  }

  const driveArch = await readDriveArch(spawn, config.systemDriveSource);

  requireGuestArch(`system drive ${config.systemDriveSource}`, driveArch, config.guestArch);

  const sha256 = await deriveFileSha256(config.systemDriveSource);

  // a sleeping VM's Firecracker snapshot reopens its drive by path, so the bytes there never change
  const systemDrivePath = buildSystemDrivePath(config.dataDir, sha256);

  if (!existsSync(systemDrivePath)) {
    writeCopy(config.systemDriveSource, systemDrivePath);
  }

  return {
    arch: config.guestArch,
    kernelPath: config.kernelPath,
    systemDrivePath,
    info: { guestKernel, systemDrive: { sha256 } },
  };
}

function probeContent(path: string, content: Uint8Array): boolean {
  return existsSync(path) && Buffer.from(content).equals(readFileSync(path));
}

function writeCopy(source: string, target: string): void {
  mkdirSync(dirname(target), { recursive: true });
  writeCopyDurably(source, target);
}
