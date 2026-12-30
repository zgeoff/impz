import type { ElasticImp, MemoryControllerDeps } from './memory-controller';

interface PendingLimit {
  lowerTo: number | null;
}

export function lowerMemoryLimit(
  deps: Pick<MemoryControllerDeps, 'hotplug' | 'limit' | 'readRamMib' | 'tryWhileRunning'>,
  imp: ElasticImp,
  state: PendingLimit,
): Promise<boolean> {
  return deps.tryWhileRunning(
    imp.id,
    async () => {
      const memory = await deps.hotplug.readGuestMemory(imp.handle);

      if (
        state.lowerTo === null ||
        memory.requestedMib > memory.pluggedMib ||
        memory.pluggedMib > state.lowerTo
      ) {
        return;
      }

      const guestMib = imp.memoryMib + memory.pluggedMib;

      const ramMib = await deps.readRamMib(imp);

      if ((ramMib ?? guestMib) <= guestMib) {
        deps.limit.setGuestMib(imp.id, guestMib, imp.handle.vmId);

        state.lowerTo = null;
      }
    },
    imp.handle.vmId,
  );
}
