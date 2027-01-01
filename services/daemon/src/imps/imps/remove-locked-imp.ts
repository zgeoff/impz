import { toSettledResult } from '@zgeoff/std';
import { requireHeldClaim } from '../../core/claims/require-held-claim';
import { buildFirecrackerHandle } from '../../core/drivers/vm/vm-handle';
import { VmSurvivedError } from '../../core/drivers/vm/vm-survived-error';
import { removeImpRow } from '../../core/life/remove/remove-imp-row';
import type { HeldRecord } from '../../core/turns/types';
import type { ImpQueries } from '../../platform/db/open-database';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import type { ImpContext } from './imp-context';
import { removeImpFiles } from './remove-imp-files';

// Removes the imp and all it uses: its VM, jail, cgroup, slot, files, RAM and row. It takes an imp
// in any state, one that was never finished included. The turn must hold the claim of a claimed imp.
export async function removeLockedImp(context: ImpContext, imp: HeldRecord): Promise<void> {
  await requireHeldClaim(context.db, imp, 'remove');
  await stopLockedImp(context, imp);

  await context.guestNetwork.leaveSlot(imp.id);

  await removeImpDisk(context, imp.id);

  await withImpTransaction(context.db, async (trx, at) => {
    await requireHeldClaim(trx, imp, 'remove');
    await removeImpRow(trx, imp.id, at);
  });
}

// Ends every VM of the imp, and gives the memory of each back once that VM is proven gone, even
// when the rest of the clean-up fails
export async function stopLockedImp(context: ImpContext, imp: HeldRecord): Promise<void> {
  const vmIds = imp.vmId === null ? [] : [imp.vmId];

  const stopped = await toSettledResult(stopRemovedImp(context, imp.id, vmIds));

  const ended =
    stopped.status === 'fulfilled'
      ? stopped.value
      : context.admission
          .listChargedVMs(imp.id)
          .filter((vmID) => context.vms.probeVmGone(imp.id, vmID));

  ended.forEach((vmID) => {
    context.admission.release(vmID);
  });

  if (stopped.status === 'rejected') {
    throw stopped.reason;
  }
}

export async function stopRemovedImp(
  context: ImpContext,
  id: string,
  vmIds: readonly string[],
  sightings?: Readonly<{
    previous: readonly string[];
    write: (vmIDs: readonly string[]) => Promise<void>;
  }>,
): Promise<readonly string[]> {
  await context.memoryWarm?.stop(id, 'destroyed');

  // Adoption replaces a lost group record with a new VM ID. Its process still owns this disk.
  const adopted = context.adoptedHandles.get(id);

  const handles = new Set(vmIds);

  if (adopted) {
    handles.add(adopted.vmId);
  }

  const observed = new Set(sightings?.previous);

  const previousSize = observed.size;

  for (const vmID of context.admission.listChargedVMs(id)) {
    if (!handles.has(vmID)) {
      observed.add(vmID);
    }
  }

  for (const vm of await context.vms.listMemoryVMs()) {
    if (vm.impID === id) {
      if (!handles.has(vm.vmID)) {
        observed.add(vm.vmID);
      }

      handles.add(vm.vmID);
    } else if (vm.socketImpID === id) {
      observed.add(vm.vmID);
    }
  }

  if (observed.size !== previousSize) {
    await sightings?.write([...observed]);
  }

  for (const vmId of handles) {
    await context.vms.stopVm(buildFirecrackerHandle(vmId), { isGraceful: false, impID: id });

    context.tracker.endVm(id, vmId);
  }

  await context.vms.removeJail(id);
  await context.cgroups.remove(id);

  for (const vmID of observed) {
    if (!context.vms.probeVmGone(id, vmID)) {
      throw new VmSurvivedError(0, `Cannot confirm exit for VM ${vmID}`, vmID);
    }
  }

  return [...new Set([...handles, ...observed])];
}

export async function removeImpDisk(context: ImpContext, id: string): Promise<void> {
  const checkpoints = await readCheckpointDisks(context.db, id);

  await removeImpFiles(context, id, checkpoints);

  context.priorityNames.delete(id);
}

// The checkpoints of the imp, each with whether anything but the imp holds its files
async function readCheckpointDisks(db: ImpQueries, impId: string) {
  const records = await db
    .selectFrom('artifacts')
    .select(['artifacts.id', 'artifacts.storage_key'])
    .select((eb) =>
      eb
        .exists(
          eb
            .selectFrom('file_holds')
            .select('holder')
            .whereRef('artifact_id', '=', 'artifacts.id')
            .where('holder', '!=', `imp:${impId}`),
        )
        .as('isKept'),
    )
    .where('kind', '=', 'checkpoint')
    .where('origin_imp_id', '=', impId)
    .where('state', '=', 'ready')
    .execute();

  return records.map((record) => ({
    id: record.id,
    key: record.storage_key,
    isPinned: Boolean(record.isKept),
  }));
}
