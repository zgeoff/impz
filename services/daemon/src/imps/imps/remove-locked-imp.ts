import {
  listCheckpoints,
  listKeptCheckpoints,
  readCheckpointDetails,
} from '../../platform/db/checkpoint-record';
import { removeImp } from '../../platform/db/list-imps';
import { findImpHandle } from './find-imp-handle';
import type { ImpContext } from './imp-context';
import type { LockedImp } from './imp-lock';
import { readOpenRestore } from './read-open-restore';
import { releaseImpSlot } from './release-imp-slot';
import { removeImpFiles } from './remove-imp-files';

// Removes the imp and everything it claimed: its VM, jail, cgroup, slot, files, RAM and row. It
// takes an imp in any state, one that was never finished included.
export async function removeLockedImp(context: ImpContext, imp: LockedImp): Promise<void> {
  await context.memoryWarm?.stop(imp.id, 'destroyed');

  const handle = findImpHandle(imp);

  if (handle !== null) {
    await context.vms.stopVm(handle, { isGraceful: false });
  }

  // A jail mount would keep a ZFS disk busy, so the jail goes before the disk, whether or not the
  // row held a VM: an earlier removal may have failed.
  await context.vms.removeJail(imp.id);
  await context.cgroups.remove(imp.id);

  await releaseImpSlot(context, imp);

  const checkpoints = await listCheckpoints(context.db, imp.id);
  const held = await readCheckpointDetails(context.db, checkpoints);

  // a pin may keep a checkpoint that the imp let go, which is still a folder under the imp
  const kept = await listKeptCheckpoints(context.db, imp.id);

  const details = [...held, ...kept];

  // a restore that never settled ends with its imp, and its stage goes first, because on ZFS it is a
  // clone of a checkpoint
  const restore = await readOpenRestore(context.db, imp.id);

  if (restore !== undefined) {
    await context.storage.removeDiskStage(imp.id, restore.id);
  }

  // a checkpoint of a migrated key is a snapshot or a folder under the imp, and goes with it
  // unless a pin keeps it
  await removeImpFiles(
    context,
    imp.id,
    details.map((detail) => ({
      id: detail.checkpoint.id,
      key: detail.checkpoint.storageKey,
      isPinned: detail.isPinned,
    })),
  );

  context.admission.release(imp.id);
  context.priorityNames.delete(imp.id);

  await removeImp(context.db, imp.id, restore?.id);
}
