import type { KernelOopsWatch } from '@impz/daemon/host/vm/host/create-kernel-oops-watch';

// The watch of a host whose kernel had no oops. A test overrides the readings it cares about.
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
