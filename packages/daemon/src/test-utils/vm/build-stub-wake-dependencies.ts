import type { WakeDependencies } from '../../vm/runtime/types';

// Wake dependencies that ask nothing of impd: the network is ready, admission admits, and the
// memory is no guest's. A test overrides the one it checks.
export function buildStubWakeDependencies(
  overrides: Partial<WakeDependencies> = {},
): WakeDependencies {
  return {
    prepareNetwork: () => Promise.resolve(),
    admitImp: () => Promise.resolve(),
    limitGuestMemory: () => Promise.resolve(),
    probeRunningVm: () => Promise.resolve(true),
    stopOomKilledImp: () => Promise.resolve(),
    readOomKills: () => null,
    probeMemoryKept: () => Promise.resolve(false),
    releaseMemory: () => Promise.resolve(),
    ...overrides,
  };
}
