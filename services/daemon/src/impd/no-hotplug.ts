import type { MemoryHotplug } from '../core/drivers/vm/types';

export const NO_HOTPLUG: MemoryHotplug = {
  readGuestMemory: () => Promise.reject(new Error('this VM runtime has no memory hotplug')),
  requestPluggedMib: () => Promise.reject(new Error('this VM runtime has no memory hotplug')),
};
