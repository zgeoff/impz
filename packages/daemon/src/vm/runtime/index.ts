export type { CpuCgroups } from '../backends/firecracker/cpu-cgroups';
export { createMemoryWarm } from '../backends/firecracker/create-memory-warm';
export type { MemoryWarm } from '../backends/firecracker/create-memory-warm';
export { TemplateRestoreError } from '../backends/firecracker/create-template-vm';
export type { JailUser } from '../backends/firecracker/create-jails';
export type { HugePages } from '../backends/firecracker/firecracker-client';
export { dropTouchedBlocks, keepTouchedBlocks } from '../backends/firecracker/keep-touched-blocks';

export {
  MAX_GROWTH_FACTOR,
  resolveMaxMemoryMib,
} from '../backends/firecracker/resolve-max-memory-mib';

export type { UffdStats } from '../backends/firecracker/start-uffd-handler';
export { readColdBootReason } from '../backends/firecracker/read-cold-boot-reason';
export { formatUnusableMemory } from '../backends/firecracker/format-unusable-memory';
export { UnusableMemoryError } from './unusable-memory-error';
export type { WakeAdmission, WakeRequest } from './vm-runtime';
