import type { MemoryIdentity, UnusableMemory } from '../../core/drivers/vm/types';

// What one hypervisor says about a memory it could load.
export interface VmBackend {
  // the host half of a memory's identity
  readonly readHostIdentity: () => MemoryIdentity;

  readonly findIncompatibility: (
    memory: MemoryIdentity,
    host: MemoryIdentity,
  ) => UnusableMemory | null;
}
