import { toSettledResult } from '@zgeoff/std';
import type { HeldRecord } from '../../turns/types';
import { stopRemovedImp } from './stop-removed-imp';
import type { VMRemovalCalls } from './types';

// Ends every VM of the imp, and gives the memory of each back once that VM is proven gone, even
// when the rest of the clean-up fails
export async function stopLockedImp(calls: VMRemovalCalls, imp: HeldRecord): Promise<void> {
  const vmIds = imp.vmId === null ? [] : [imp.vmId];

  const stopped = await toSettledResult(stopRemovedImp(calls, imp.id, vmIds));

  const ended =
    stopped.status === 'fulfilled'
      ? stopped.value
      : calls.admission
          .listChargedVMs(imp.id)
          .filter((vmID) => calls.vms.probeVmGone(imp.id, vmID));

  ended.forEach((vmID) => {
    calls.admission.release(vmID);
  });

  if (stopped.status === 'rejected') {
    throw stopped.reason;
  }
}
