import type { MemoryIdentity } from '../../core/drivers/vm/types';
import type { SnapshotIdentity } from './snapshot-meta';

const PAGES: Readonly<Record<NonNullable<SnapshotIdentity['hugePages']>, MemoryIdentity['pages']>> =
  { None: 'host', '2M': 'huge', Transparent: 'transparent' };

// A file written before the memory identity has no hypervisor, architecture or CPU template, and
// those read as Firecracker on x86_64 with no template.
export function toMemoryIdentity(meta: Readonly<SnapshotIdentity>): MemoryIdentity {
  return {
    vmm: 'firecracker',
    arch: meta.arch ?? 'x86_64',
    vmmVersion: meta.firecrackerVersion,
    formatVersion: meta.snapshotVersion,
    hostBuild: meta.hostKernel,
    cpuTemplate: 'none',
    cpu: { model: meta.cpuModel ?? null, flags: meta.cpuFlags ?? null },
    guestKernel: meta.guestKernel,
    systemDrive: meta.systemDrive,
    systemDrivePath: meta.systemDrivePath ?? null,
    agentVersion: meta.agentVersion ?? 'unknown',
    ipv6Prefix: meta.ipv6Prefix ?? null,
    subnet: meta.subnet ?? '',
    pages: PAGES[meta.hugePages ?? 'None'],
  };
}
