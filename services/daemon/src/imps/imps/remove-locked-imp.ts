import type { HeldRecord } from '../../core/turns/types';
import {
  listCheckpoints,
  listKeptCheckpoints,
  readCheckpointDetails,
} from '../../platform/db/checkpoint-record';
import { removeImp } from '../../platform/db/list-imps';
import { buildFirecrackerHandle } from '../../vm/imps-contract/vm-handle';
import type { ImpContext } from './imp-context';
import { releaseImpSlot } from './release-imp-slot';
import { removeImpFiles } from './remove-imp-files';

// Removes the imp and everything it claimed: its VM, jail, cgroup, slot, files, RAM and row. It
// takes an imp in any state, one that was never finished included.
export async function removeLockedImp(context: ImpContext, imp: HeldRecord): Promise<void> {
  const vmIds = imp.vmId === null ? [] : [imp.vmId];

  await stopRemovedImp(context, imp.id, vmIds);
  await releaseImpSlot(context, imp);
  await removeImpDisk(context, imp.id);
  await removeImp(context.db, imp.id);
}

export async function stopRemovedImp(
  context: ImpContext,
  id: string,
  vmIds: readonly string[],
): Promise<void> {
  await context.memoryWarm?.stop(id, 'destroyed');

  // Adoption replaces a lost group record with a new VM ID. Its process still owns this disk.
  const adopted = context.adoptedHandles.get(id);

  const handles = new Set(vmIds);

  if (adopted) {
    handles.add(adopted.vmId);
  }

  for (const vmId of handles) {
    await context.vms.stopVm(buildFirecrackerHandle(vmId), { isGraceful: false });

    context.tracker.endVm(id, vmId);
  }

  context.admission.release(id);

  await context.vms.removeJail(id);
  await context.cgroups.remove(id);
}

export async function removeImpDisk(context: ImpContext, id: string): Promise<void> {
  const checkpoints = await listCheckpoints(context.db, id);
  const held = await readCheckpointDetails(context.db, checkpoints);

  // a pin may keep a checkpoint that the imp let go, which is still a folder under the imp
  const kept = await listKeptCheckpoints(context.db, id);

  const details = [...held, ...kept];

  // a checkpoint of a migrated key is a snapshot or a folder under the imp, and goes with it
  // unless a pin keeps it
  await removeImpFiles(
    context,
    id,
    details.map((detail) => ({
      id: detail.checkpoint.id,
      key: detail.checkpoint.storageKey,
      isPinned: detail.isPinned,
    })),
  );

  context.priorityNames.delete(id);
}
