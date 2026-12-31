import type { HeldRecord } from '../../turns/types';
import type { MatchDependencies } from './types';

// Drops the memory that a sleeping imp can't wake from any more, so its next start is a cold boot.
// The VM that impd stopped for it is gone by now. With null, the VM went by itself. The row changes
// with the memory: a restart between the two would lose the kernel fault that holds the disk.
export async function discardSleep(
  deps: Pick<MatchDependencies, 'faults' | 'prepareMemoryDrop' | 'updateState'>,
  imp: HeldRecord,
  vmID: string | null,
): Promise<HeldRecord> {
  // read before the memory goes, so a fault that comes meanwhile isn't laid on this VM
  deps.faults.sampleKernelFault(imp, vmID);

  const fault = deps.faults.readVMFault(imp, vmID);

  const writeDrop = await deps.prepareMemoryDrop(imp.id);

  return deps.updateState(
    imp,
    { kind: 'stopped', how: 'memory-gone', vmID, unexpected: vmID === null, fault },
    writeDrop,
  );
}
