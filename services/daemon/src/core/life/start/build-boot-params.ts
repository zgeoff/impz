import type { SlotLease } from '../../../platform/db/slot-lease';
import type { BootParams } from '../../../vm/runtime/boot-params';
import type { BootPlan } from './types';

export function buildBootParams(plan: Readonly<BootPlan>, lease: Readonly<SlotLease>): BootParams {
  return {
    vmId: plan.vmId,
    impId: plan.impId,
    slot: plan.slot,
    leaseId: lease.leaseId,
    cpu: { limit: plan.cpu.limit, weight: plan.cpu.weight },
    memoryMib: plan.memoryMib,
    jailUid: plan.jailUid,
    readOnlyFiles: [plan.kernelPath, plan.systemDrivePath],
    purpose: 'boot',
    arch: plan.arch,
    kernelPath: plan.kernelPath,
    systemDrivePath: plan.systemDrivePath,
    hostname: plan.hostname,
    vcpus: plan.vcpus,
    maxMemoryMib: plan.maxMemoryMib,
    hugePages: plan.hugePages ?? null,
    dns: [...plan.dns],
    isIdentityReset: plan.isIdentityReset,
    link: lease.link,
  };
}
