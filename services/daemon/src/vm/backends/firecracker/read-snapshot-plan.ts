import type { SnapshotPlan } from '../../../core/drivers/vm/types';
import type { FirecrackerClient } from './firecracker-client';

// Reads what a snapshot of the VM can be. A Full snapshot reads every guest page, and on a 2 MiB VM
// that takes a pool page for each block the guest never touched. Firecracker writes a Diff of an
// untracked VM from mincore(2), which finds every block the guest holds.
export async function readSnapshotPlan(
  api: Pick<FirecrackerClient, 'loadMachineConfig'>,

  // whether a page handler serves the VM's 2 MiB memory; one that booted with no handler holds
  // untouched memory that is zero
  isHandlerServing: boolean,
): Promise<SnapshotPlan> {
  const config = await api.loadMachineConfig().catch(() => null);

  if (config?.hugePages === '2M') {
    return { type: 'Diff', isOnBase: isHandlerServing };
  }

  return config?.isTrackingDirtyPages === true
    ? { type: 'Diff', isOnBase: true }
    : { type: 'Full', isOnBase: false };
}
