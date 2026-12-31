import type { HeldRecord } from '../../turns/types';
import type { MatchDependencies } from './types';

// Drops the memory that a sleeping imp can't wake from any more, so its next start is a cold boot.
// The VM that impd stopped for it is gone by now. With null, the VM went by itself.
export async function discardSleep(
  deps: Pick<MatchDependencies, 'dropMemory' | 'faults' | 'updateState'>,
  imp: HeldRecord,
  vmID: string | null,
): Promise<HeldRecord> {
  await deps.dropMemory(imp.id, null);

  deps.faults.sampleKernelFault(imp, vmID);

  return deps.updateState(imp, {
    kind: 'fallback',
    vmID,
    unexpected: vmID === null,
    fault: deps.faults.readVMFault(imp, vmID),
  });
}
