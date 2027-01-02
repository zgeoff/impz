import { buildStubKernelOopsWatch } from '@impz/testing/stand-in/build-stub-kernel-oops-watch';

// The next impd finds a kernel fault from the same host boot, with the affected VM still named.
export function buildHostFault() {
  const owners = new Set<string>();

  const bootID = '4139d5fe-7cfd-4d5c-bfd7-f181776def53';

  const watch = buildStubKernelOopsWatch({
    readFlag: () => (owners.size === 0 ? 'clear' : 'set'),
    isOopsed: () => owners.size > 0,
    readOopsSeenAt: (baseline) =>
      baseline === true && owners.size > 0 ? Date.UTC(2026, 0, 1, 1) : null,
    readCurrentBootId: () => bootID,
    readOopsOwners: () => owners,
  });

  return { owners, bootID, watch };
}
