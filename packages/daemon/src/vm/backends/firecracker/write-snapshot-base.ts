import type { FirecrackerClient, SnapshotType } from './firecracker-client';

interface SnapshotBases {
  // whether a page handler serves the VM's 2 MiB memory; one that booted with no handler holds
  // untouched memory that is zero
  readonly isHandlerServing: boolean;

  // Copies the memory that the VM woke from into the snapshot's file, or null for a VM with no
  // such memory, which takes a Full snapshot.
  readonly cloneBase: (() => Promise<void>) | null;
}

interface SnapshotPlan {
  readonly step: 'copyBase' | 'copyBaseFailed' | null;
  readonly type: SnapshotType;
}

// A Full snapshot reads every guest page, and on a 2 MiB VM that takes a pool
// page for each block the guest never touched. Firecracker writes a Diff of an
// untracked VM from mincore(2), which finds every block the guest holds.
export async function writeSnapshotBase(
  api: Pick<FirecrackerClient, 'loadMachineConfig'>,
  bases: Readonly<SnapshotBases>,
): Promise<SnapshotPlan> {
  const config = await api.loadMachineConfig().catch(() => null);

  if (config?.hugePages === '2M') {
    if (!bases.isHandlerServing) {
      return { step: null, type: 'Diff' };
    }

    return copyBase(bases.cloneBase);
  }

  if (config?.isTrackingDirtyPages !== true) {
    return { step: null, type: 'Full' };
  }

  return copyBase(bases.cloneBase);
}

async function copyBase(cloneBase: SnapshotBases['cloneBase']): Promise<SnapshotPlan> {
  if (cloneBase === null) {
    return { step: null, type: 'Full' };
  }

  // The copy is safe while the guest runs, because the guest never writes into the file it maps.
  try {
    await cloneBase();

    return { step: 'copyBase', type: 'Diff' };
  } catch {
    return { step: 'copyBaseFailed', type: 'Full' };
  }
}
