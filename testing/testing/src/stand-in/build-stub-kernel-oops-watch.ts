import type { KernelOopsWatch } from '@impz/daemon/host/vm/host/create-kernel-oops-watch';

export function buildStubKernelOopsWatch(
  overrides: Partial<KernelOopsWatch> = {},
): KernelOopsWatch {
  return {
    readFlag: () => 'clear',
    isOopsed: () => false,
    readOopsSeenAt: () => null,
    readCurrentBootId: () => null,
    readOopsOwners: () => null,
    ...overrides,
  };
}
