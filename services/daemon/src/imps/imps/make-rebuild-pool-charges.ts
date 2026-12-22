import { listImps } from '../../platform/db/list-imps';
import { readVmIdentity } from '../../vm/sleep/vm-identity';
import { findImpHandle } from './find-imp-handle';
import type { ImpHost, ImpMemory, ImpVms } from './imp-context';

// Charges each running elastic pool guest what it reports again, which an impd that restarted no
// longer knows. A guest that cannot be read counts its maximum until the memory controller reads it.
export function makeRebuildPoolCharges(context: ImpHost & ImpVms & ImpMemory): () => Promise<void> {
  return async () => {
    const hotplug = context.vms.hotplug;

    if (hotplug === null) {
      return;
    }

    const imps = await listImps(context.db);

    await Promise.all(
      imps.map(async (imp) => {
        const handle = findImpHandle(imp);

        if (
          handle === null ||
          imp.state !== 'running' ||
          imp.maxMemoryMib <= imp.memoryMib ||
          readVmIdentity(context.findPaths(imp.id))?.hugePages !== '2M'
        ) {
          return;
        }

        const memory = await hotplug.readGuestMemory(handle).catch(() => null);

        if (memory === null) {
          return;
        }

        await context.admission.settlePool({
          id: imp.id,
          handle,
          baseMib: imp.memoryMib,
          pluggedMib: memory.pluggedMib,
          requestedMib: memory.requestedMib,
        });
      }),
    );
  };
}
