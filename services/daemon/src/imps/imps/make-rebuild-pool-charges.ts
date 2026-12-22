import { getErrorMessage } from '@impz/shared';
import { listImps } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { MemoryHotplug } from '../../vm/runtime/vm-runtime';
import { readVmIdentity } from '../../vm/sleep/vm-identity';
import { findImpHandle } from './find-imp-handle';
import type { ImpHost, ImpMemory, ImpVms } from './imp-context';

// Charges each running elastic pool guest what it reports again, which an impd that restarted no
// longer knows. A guest that cannot be read counts its maximum until the memory controller reads it,
// and holds up neither the others nor the start.
export function makeRebuildPoolCharges(context: ImpHost & ImpVms & ImpMemory): () => Promise<void> {
  const settleImp = async (hotplug: MemoryHotplug, imp: ImpRecord): Promise<void> => {
    const handle = findImpHandle(imp);

    if (
      handle === null ||
      imp.state !== 'running' ||
      imp.maxMemoryMib <= imp.memoryMib ||
      readVmIdentity(context.findPaths(imp.id))?.hugePages !== '2M'
    ) {
      return;
    }

    try {
      const memory = await hotplug.readGuestMemory(handle);

      await context.admission.settlePool({
        id: imp.id,
        handle,
        baseMib: imp.memoryMib,
        pluggedMib: memory.pluggedMib,
        requestedMib: memory.requestedMib,
      });
    } catch (error) {
      getImpdLogger('imps')
        .with({ imp: imp.name })
        .warning('counts its maximum on the huge page pool, since it cannot be read: {error}', {
          error: getErrorMessage(error),
        });
    }
  };

  return async () => {
    const hotplug = context.vms.hotplug;

    if (hotplug === null) {
      return;
    }

    const imps = await listImps(context.db);

    await Promise.all(imps.map((imp) => settleImp(hotplug, imp)));
  };
}
