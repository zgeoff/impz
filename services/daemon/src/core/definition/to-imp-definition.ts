import type { ColdBoot, Definition } from '../write-imp/imp';
import type { StoredImp } from '../write-imp/stored-imp';

export function toImpDefinition(
  imp: Readonly<StoredImp>,
  coldBoots: readonly ColdBoot[],
): Definition {
  return {
    name: imp.name,
    project: imp.project,
    owner: imp.owner,
    labels: imp.labels,
    imageName: imp.imageName ?? imp.imageDigest,
    imageDigest: imp.imageDigest,
    vcpus: imp.vcpus,
    memoryMib: imp.memoryMib,
    maxMemoryMib: imp.maxMemoryMib,
    cpuLimit: imp.cpuLimit,
    cpuWeight: imp.cpuWeight,
    diskBytes: imp.diskBytes,
    httpPort: imp.httpPort,
    servicePorts: imp.servicePorts,
    isBackedUp: imp.isBackedUp,
    needsNewIdentity: imp.needsNewIdentity,
    needsDiskGrow: imp.needsDiskGrow,
    coldBoots,
  };
}
