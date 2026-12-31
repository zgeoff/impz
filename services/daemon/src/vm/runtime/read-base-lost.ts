import type { VmHandle } from '../../core/drivers/vm/vm-handle';
import { baseLostFile } from './base-lost-file';
import type { VmSteps } from './vm-steps';

// Whether a failed snapshot cost the VM the base of its next diff. Only a VM with a dirty page log
// can lose it: on 2 MiB pages Firecracker asks mincore(2) at each snapshot what the guest holds, and
// a full snapshot there takes a pool page for each block the guest never touched.
export async function readBaseLost(
  steps: Pick<VmSteps, 'readDirtyTracking'>,
  handle: VmHandle,
  snapshotDir: string,
  base: Readonly<{ artifactId: string }> | null,
): Promise<boolean> {
  if (base === null || !baseLostFile.probe(snapshotDir, base.artifactId)) {
    return false;
  }

  const isTracking = await steps.readDirtyTracking(handle).catch(() => true);

  return isTracking;
}
