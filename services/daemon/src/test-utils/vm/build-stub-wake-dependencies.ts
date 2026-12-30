import type { WakeDependencies } from '../../vm/runtime/types';

// Wake dependencies that ask nothing of impd: admission admits, and the
// memory is no guest's. A VM has a grant once admission admits it. A test overrides the one it checks.
export function buildStubWakeDependencies(
  overrides: Partial<WakeDependencies> = {},
): WakeDependencies {
  const granted = new Set<string>();

  return {
    hasGrant: (vmID) => granted.has(vmID),
    releaseGrant: (_impID, vmID) => {
      granted.delete(vmID);

      return Promise.resolve();
    },
    readHugePages: () => null,
    commitSnapshotPool: () => Promise.resolve(),
    limitGuestMemory: () => Promise.resolve(),
    probeRunningVm: () => Promise.resolve(true),
    probeBootTemplate: () => Promise.resolve(false),
    probeVmHeld: () => Promise.resolve(false),
    recordVmLaunch: () => {},
    writeVmEnd: () => Promise.resolve(false),
    sampleKernelFault: () => {},
    readKernelFault: () => null,
    stopOomKilledImp: () => Promise.resolve(),
    readOomKills: () => null,
    probeMemoryKept: () => Promise.resolve(false),
    releaseMemory: () => Promise.resolve(),
    spendMemory: () => Promise.resolve(),
    writeMemoryUsed: () => Promise.resolve(),
    restoreMemory: () => Promise.resolve(),
    ...overrides,
    admitRecoveredBoot: async (params, signal) => {
      await overrides.admitRecoveredBoot?.(params, signal);

      granted.add(params.vmId);
    },
    admitImp: async (impID, options) => {
      await overrides.admitImp?.(impID, options);

      granted.add(options.handle.vmId);
    },
  };
}
