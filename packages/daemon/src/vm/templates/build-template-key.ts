import { createHash } from 'node:crypto';
import type { GuestArch } from '@impz/api';
import type { HugePages } from '../backends/firecracker/firecracker-client';
import { VM_DEVICES, pickBaseBootArgs } from '../backends/firecracker/setup-vm';
import type { HostIdentity } from '../sleep/vm-identity';

export function buildTemplateBootArgs(arch: GuestArch): string {
  return [...pickBaseBootArgs(arch), 'imp.template=1'].join(' ');
}

export interface TemplateShape {
  readonly vcpus: number;
  readonly memoryMib: number;

  // the host's own pages when left out
  readonly hugePages?: HugePages;
}

export function buildTemplateKey(identity: Readonly<HostIdentity>, shape: Readonly<TemplateShape>) {
  const fields = {
    guestKernel: identity.guestKernel,
    systemDrive: identity.systemDrive,
    firecrackerVersion: identity.firecrackerVersion,
    snapshotVersion: identity.snapshotVersion,
    hostKernel: identity.hostKernel,

    // The guest kernel picks its code paths on the CPU it boots on, and a cloud host's CPU can
    // change at a reboot, which faults a restore.
    cpuModel: identity.cpuModel,
    cpuFlags: identity.cpuFlags,
    bootArgs: buildTemplateBootArgs(identity.arch),
    devices: VM_DEVICES,
    memoryMib: shape.memoryMib,
    vcpus: shape.vcpus,

    // a 4 KiB template keeps the key it had before guests could run on huge pages
    ...(shape.hugePages === '2M' && { hugePages: shape.hugePages }),
  };

  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}
