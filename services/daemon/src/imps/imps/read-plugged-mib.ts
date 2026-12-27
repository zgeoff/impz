import type { HeldRecord } from '../../core/turns/types';
import type { VmHandle } from '../../vm/imps-contract/vm-handle';
import type { ImpVms } from './imp-context';

// What the guest holds plugged above its base memory, which its memory file holds too. A guest that
// cannot be read is taken to hold all it may.
export async function readPluggedMib(
  context: Pick<ImpVms, 'vms'>,
  imp: Pick<HeldRecord, 'memoryMib' | 'maxMemoryMib'>,
  handle: VmHandle,
): Promise<number> {
  const hotplug = context.vms.hotplug;

  if (imp.maxMemoryMib <= imp.memoryMib || hotplug === null) {
    return 0;
  }

  try {
    const memory = await hotplug.readGuestMemory(handle);

    return Math.max(memory.pluggedMib, memory.requestedMib);
  } catch {
    return imp.maxMemoryMib - imp.memoryMib;
  }
}
