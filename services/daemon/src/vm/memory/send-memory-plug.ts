import type { GuestMemory } from '../backends/firecracker/vm-runner';
import type { ElasticImp, MemoryControllerDeps } from './memory-controller';

export async function sendMemoryPlug(
  deps: Pick<MemoryControllerDeps, 'hotplug' | 'limit' | 'keepGrow' | 'releaseGrow'>,
  imp: ElasticImp,
  memory: Readonly<GuestMemory>,
  pluggedMib: number,
): Promise<'sent' | 'uncertain'> {
  try {
    await deps.hotplug.requestPluggedMib(imp.handle, pluggedMib);

    deps.keepGrow?.(imp.handle.vmId);

    return 'sent';
  } catch (error) {
    const seen = await deps.hotplug.readGuestMemory(imp.handle).catch(() => null);

    // the next reading of the guest says whether the plug landed
    if (seen === null || seen.requestedMib === pluggedMib) {
      deps.keepGrow?.(imp.handle.vmId);

      return seen === null ? 'uncertain' : 'sent';
    }

    deps.releaseGrow(imp.handle.vmId);
    deps.limit.setGuestMib(imp.id, imp.memoryMib + memory.pluggedMib, imp.handle.vmId);
    throw error;
  }
}
