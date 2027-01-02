import { toTagged } from '@zgeoff/std';
import type { ImpRecord } from '../rows/list-imps';
import type { ImpID } from '../tables/types';
import type { StoredImp } from './stored-imp';

export function toStoredImp(row: Readonly<ImpRecord>): StoredImp {
  return {
    id: toTagged<ImpID>(row.id),
    name: row.name,
    project: row.project,
    owner: row.owner,
    labels: row.labels,
    imageName: row.imageName,
    imageFilesID: row.imageArtifactId,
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
    isBuilder: row.kind === 'builder',
    state: row.state,
    error: row.error,
    vmID: row.vmId,
    sleepVMID: row.sleepVMID,
    slot: row.slot,
    ip: row.ip,
    claim: row.claim ?? null,
    lastActiveAtMs: row.lastActiveAt.getTime(),
    lastRequestAtMs: row.lastRequestAt?.getTime() ?? null,
    awakeUntilMs: row.holdUntil?.getTime() ?? null,
    createdAtMs: row.createdAt.getTime(),
    madeWith:
      row.firecrackerVersion === null ? null : { firecrackerVersion: row.firecrackerVersion },
    diskChangedAtMs: row.diskChangedAtMs,
    hasHostFaultHold: row.hasOopsHold,
    hostFaultBootID: row.oopsBootId,
    sleptAtMs: row.sleptAt?.getTime() ?? null,
    wakes: row.wakeCount,
    awakeMs: row.awakeMs,
    awakeSinceMs: row.awakeSince?.getTime() ?? null,
  };
}
