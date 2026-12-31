import type { VmHandle } from '../../../vm/imps-contract/vm-handle';
import type { HeldRecord } from '../../turns/types';
import type { SleepsDependencies } from './types';

interface PluggedReads {
  readonly vms: Pick<SleepsDependencies['vms'], 'hotplug'>;
}

// What the guest holds plugged above its base memory, which its memory file holds too. A guest that
// cannot be read is taken to hold all it may.
export async function readPluggedMib(
  deps: PluggedReads,
  imp: Pick<HeldRecord, 'memoryMib' | 'maxMemoryMib'>,
  handle: VmHandle,
): Promise<number> {
  const hotplug = deps.vms.hotplug;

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
