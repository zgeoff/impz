import { listColdBoots } from '../../platform/db/list-cold-boots';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpQueries } from '../../platform/db/open-database';
import { readImpClaim } from '../../platform/db/read-imp-claim';
import type { ImpClaimRecord } from '../../platform/db/read-imp-claim';
import type { Definition } from '../definition-schema';
import { toCoreImpID } from '../to-core-imp-id';
import type { Imp } from '../types';

export interface FoundImp {
  readonly imp: Imp;
  readonly claim: ImpClaimRecord | null;
  readonly hasVm: boolean;
}

export async function readCoreImp(db: ImpQueries, id: string): Promise<FoundImp | null> {
  const record = await readImpById(db, id);

  if (record === undefined) {
    return null;
  }

  const claim = await readImpClaim(db, id);
  const coldBoots = await listColdBoots(db, id);

  return {
    imp: {
      ...toDefinition(record, coldBoots),
      id: toCoreImpID(record.id),
      state: record.state,
      claim: claim === null ? null : { feature: claim.feature, isHidden: claim.isHidden },
    },
    claim,
    hasVm: record.vmId !== null,
  };
}

function toDefinition(record: Readonly<ImpRecord>, coldBoots: Definition['coldBoots']): Definition {
  return {
    name: record.name,
    project: record.project,
    labels: record.labels,
    owner: record.owner,

    // an imp made before images had names shows the digest
    imageName: record.imageName ?? record.imageDigest,
    imageDigest: record.imageDigest,
    vcpus: record.vcpus,
    memoryMib: record.memoryMib,
    maxMemoryMib: record.maxMemoryMib,
    cpuLimit: record.cpu.limit,
    cpuWeight: record.cpu.weight,
    diskBytes: record.diskBytes,
    httpPort: record.httpPort,
    servicePorts: record.servicePorts,
    isBackedUp: record.isBackedUp,
    needsNewIdentity: record.isIdentityResetPending,
    needsDiskGrow: record.isDiskGrowPending,
    coldBoots,
  };
}
