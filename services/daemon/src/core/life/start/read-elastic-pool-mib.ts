import type { HostResources } from '../../../vm/host/host-resources';
import type { VmHandle } from '../../../vm/imps-contract/vm-handle';
import type { HugePages } from '../../../vm/runtime';
import type { VmRuntime } from '../../../vm/runtime/vm-runtime';
import type { HeldRecord } from '../../turns/types';
import { findElasticPoolMib, getPoolChargeMib } from './get-pool-charge-mib';

interface PoolReaders {
  readonly vms: Pick<VmRuntime, 'hotplug'>;
  readonly host: Pick<HostResources, 'hugePages' | 'poolCap'>;
}

// What a VM that exists already holds of the pool, from what it reports and what the host counts;
// its whole charge where it cannot be read or its cap does not reach it, and undefined for any VM but an elastic one on the pool.
export async function readElasticPoolMib(
  context: PoolReaders,
  imp: Pick<HeldRecord, 'id' | 'memoryMib' | 'maxMemoryMib'>,
  hugePages: HugePages | null | undefined,
  handle: VmHandle,
): Promise<number | undefined> {
  const wholeMib = findElasticPoolMib(imp, hugePages, undefined);
  const hotplug = context.vms.hotplug;

  if (wholeMib === undefined || hotplug === null) {
    return wholeMib;
  }

  try {
    const memory = await hotplug.readGuestMemory(handle);
    const isCapped = await context.host.poolCap?.probeCapped(imp.id, handle);

    if (isCapped !== true) {
      return wholeMib;
    }

    const heldMib = await context.host.hugePages?.readHugetlbMib(handle);

    if (heldMib === undefined || heldMib === null) {
      return wholeMib;
    }

    const seenMib = imp.memoryMib + Math.max(memory.pluggedMib, memory.requestedMib);

    return Math.min(getPoolChargeMib(imp, hugePages), Math.max(seenMib, heldMib));
  } catch {
    return wholeMib;
  }
}
