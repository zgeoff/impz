import { existsSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { release } from 'node:os';
import { FallbackSchema, GuestArchSchema } from '@impz/api';
import * as z from 'zod';
import type { SpawnProcessSync } from '../../platform/process/types';
import { writeFileDurably } from '../../platform/process/write-file-durably';
import type { ImpPaths } from '../storage/build-imp-paths';
import type { SystemFiles } from '../storage/setup-system-files';
import { readCpuIdentity } from './cpu-identity';
import type { CpuIdentity } from './cpu-identity';

export const VmIdentitySchema = z.object({
  // an identity written before guest architectures belongs to an x86_64 host
  arch: GuestArchSchema.default('x86_64'),
  firecrackerVersion: z.string(),
  snapshotVersion: z.string(),
  hostKernel: z.string(),
  guestKernel: z.string(),
  systemDrive: z.string(),
  systemDrivePath: z.string(),
  agentVersion: z.string(),
  bootReason: z.string().nullable(),
  ipv6Prefix: z.string().nullable().optional(),

  // IMP_SUBNET, for a guest whose own address the subnet derives: one on a host tap
  subnet: z.string().nullable().optional(),
  cpuModel: z.string().optional(),
  cpuFlags: z.string().optional(),

  // a VM on 2 MiB pages restores only through a page handler, and holds pool pages; one on
  // transparent huge pages wakes on the host's own pages
  hugePages: z.enum(['None', '2M', 'Transparent']).optional(),

  // why the wake that started this boot could not use its memory; a sleep clears it
  fallback: FallbackSchema.nullable().optional(),
});

export type VmIdentity = z.infer<typeof VmIdentitySchema>;

export type HostIdentity = Omit<
  VmIdentity,
  'agentVersion' | 'bootReason' | 'hugePages' | 'fallback'
> &
  CpuIdentity;

interface VersionProbeOptions {
  readonly stdout: 'pipe';
  readonly stderr: 'ignore';
}

// Bun's spawnSync, or a stand-in that returns only the output the probe reads
export type SpawnVersionProbeStandIn = (
  argv: string[],
  options: VersionProbeOptions,
) => { readonly stdout: Buffer };

export type SpawnVersionProbe = SpawnProcessSync | SpawnVersionProbeStandIn;

export function readHostIdentity(
  spawnSync: SpawnVersionProbe,
  firecrackerBin: string,
  systemFiles: Readonly<SystemFiles>,
  ipv6Prefix: string | null = null,
): HostIdentity {
  return {
    ...readCpuIdentity(),
    arch: systemFiles.arch,
    ipv6Prefix,
    firecrackerVersion: readVersionOutput(spawnSync, firecrackerBin, '--version'),
    snapshotVersion: readVersionOutput(spawnSync, firecrackerBin, '--snapshot-version'),
    hostKernel: release(),
    guestKernel: systemFiles.info.guestKernel.sha256,
    systemDrive: systemFiles.info.systemDrive.sha256,
    systemDrivePath: systemFiles.systemDrivePath,
  };
}

export function writeVmIdentity(paths: Readonly<ImpPaths>, identity: Readonly<VmIdentity>): void {
  writeFileDurably(paths.vmIdentity, `${JSON.stringify(identity, null, 2)}\n`);
}

export function readVmIdentity(paths: Readonly<ImpPaths>): VmIdentity | null {
  if (!existsSync(paths.vmIdentity)) {
    return null;
  }

  try {
    return VmIdentitySchema.parse(JSON.parse(readFileSync(paths.vmIdentity, 'utf8')));
  } catch {
    return null;
  }
}

export async function readBootIdentity(paths: Readonly<ImpPaths>): Promise<VmIdentity | null> {
  try {
    const text = await readFile(paths.vmIdentity, 'utf8');

    return VmIdentitySchema.parse(JSON.parse(text));
  } catch {
    return null;
  }
}

export const UNKNOWN_VERSION = 'unknown';

function readVersionOutput(spawnSync: SpawnVersionProbe, bin: string, flag: string): string {
  try {
    const result = spawnSync([bin, flag], { stdout: 'pipe', stderr: 'ignore' });
    const match = /v\d+\.\d+\.\d+/u.exec(result.stdout.toString());

    return match?.[0] ?? UNKNOWN_VERSION;
  } catch {
    return UNKNOWN_VERSION;
  }
}
