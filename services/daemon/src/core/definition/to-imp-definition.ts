import type { ImpRecord } from '../../platform/db/list-imps';
import type { ColdBoot, Definition } from '../write-imp/imp';

export function toImpDefinition(row: ImpRecord, coldBoots: readonly ColdBoot[]): Definition {
  return {
    name: row.name,
    project: row.project,
    owner: row.owner,
    labels: row.labels,
    imageName: row.imageName ?? row.imageDigest,
    imageDigest: row.imageDigest,
    vcpus: row.vcpus,
    memoryMib: row.memoryMib,
    maxMemoryMib: row.maxMemoryMib,
    cpuLimit: row.cpu.limit,
    cpuWeight: row.cpu.weight,
    diskBytes: row.diskBytes,
    httpPort: row.httpPort,
    servicePorts: row.servicePorts,
    isBackedUp: row.isBackedUp,
    needsNewIdentity: row.isIdentityResetPending,
    needsDiskGrow: row.isDiskGrowPending,
    coldBoots,
  };
}
