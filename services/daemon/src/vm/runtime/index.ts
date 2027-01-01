export type { CpuCgroups } from '../backends/firecracker/cpu-cgroups';
export { createMemoryWarm } from '../backends/firecracker/create-memory-warm';
export type { MemoryWarm } from '../backends/firecracker/create-memory-warm';
export type { JailUser } from '../backends/firecracker/create-jails';
export { dropTouchedBlocks, keepTouchedBlocks } from '../backends/firecracker/keep-touched-blocks';
export type { GroupIndex } from '../backends/firecracker/create-group-index';
export type { GroupRecord } from '../backends/firecracker/group-record';

export {
  GROW_STEP_MIB,
  MAX_GROWTH_FACTOR,
  getLowMib,
  getRegionMib,
  getSpareTotalMib,
  getStructPageMib,
  resolveMaxMemoryMib,
  toWholeBlocks,
} from '../backends/firecracker/resolve-max-memory-mib';

export { readColdBootReason } from '../backends/firecracker/read-cold-boot-reason';
export { formatUnusableMemory } from '../backends/firecracker/format-unusable-memory';
