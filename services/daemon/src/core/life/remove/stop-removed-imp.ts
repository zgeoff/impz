import { buildFirecrackerHandle } from '../../drivers/vm/vm-handle';
import { VmSurvivedError } from '../../drivers/vm/vm-survived-error';
import type { VMRemovalCalls } from './types';

// Ends every VM that the host has for the imp, and returns the IDs of those it proved gone
export async function stopRemovedImp(
  calls: VMRemovalCalls,
  id: string,
  vmIds: readonly string[],
  sightings?: Readonly<{
    previous: readonly string[];
    write: (vmIDs: readonly string[]) => Promise<void>;
  }>,
): Promise<readonly string[]> {
  await calls.memoryWarm?.stop(id, 'destroyed');

  // Adoption replaces a lost group record with a new VM ID. Its process still owns this disk.
  const adopted = calls.adoptedHandles.get(id);

  const handles = new Set(vmIds);

  if (adopted) {
    handles.add(adopted.vmId);
  }

  const observed = new Set(sightings?.previous);

  const previousSize = observed.size;

  for (const vmID of calls.admission.listChargedVMs(id)) {
    if (!handles.has(vmID)) {
      observed.add(vmID);
    }
  }

  for (const vm of await calls.vms.listMemoryVMs()) {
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
    await calls.vms.stopVm(buildFirecrackerHandle(vmId), { isGraceful: false, impID: id });

    calls.tracker.endVm(id, vmId);
  }

  await calls.vms.removeJail(id);
  await calls.cgroups.remove(id);

  for (const vmID of observed) {
    if (!calls.vms.probeVmGone(id, vmID)) {
      throw new VmSurvivedError(0, `Cannot confirm exit for VM ${vmID}`, vmID);
    }
  }

  return [...new Set([...handles, ...observed])];
}
