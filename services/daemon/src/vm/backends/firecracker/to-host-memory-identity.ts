import type { MemoryIdentity } from '../../../core/drivers/vm/types';
import type { HostIdentity } from '../../sleep/vm-identity';

// The host half of a memory identity. The host has no memory of its own, so it takes the agent
// version and page mode that no check compares from what a fresh guest would have.
export function toHostMemoryIdentity(host: Readonly<HostIdentity>): MemoryIdentity {
  return {
    vmm: 'firecracker',
    arch: host.arch,
    vmmVersion: host.firecrackerVersion,
    formatVersion: host.snapshotVersion,
    hostBuild: host.hostKernel,
    cpuTemplate: 'none',
    cpu: { model: host.cpuModel, flags: host.cpuFlags },
    guestKernel: host.guestKernel,
    systemDrive: host.systemDrive,
    systemDrivePath: host.systemDrivePath,
    agentVersion: 'unknown',
    ipv6Prefix: host.ipv6Prefix ?? null,
    subnet: host.subnet ?? null,
    pages: 'host',
  };
}
