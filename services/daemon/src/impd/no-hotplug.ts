import type { MemoryHotplug } from '../vm/runtime/vm-runtime';

export const NO_HOTPLUG: MemoryHotplug = {
  readGuestMemory: () => Promise.reject(new Error('this VM runtime has no memory hotplug')),
  requestPluggedMib: () => Promise.reject(new Error('this VM runtime has no memory hotplug')),
};
