import { systemClock } from '@zgeoff/std';
import type { Config } from '../../config';
import { createVmDriver } from '../../drivers/vm/create-vm-driver';
import { deriveSlotAddress } from '../../host-net/net/derive-slot-address';
import type { CpuCgroups } from '../../vm/backends/firecracker/cpu-cgroups';
import { createFirecrackerBackend } from '../../vm/backends/firecracker/create-firecracker-backend';
import { createGroupIndex } from '../../vm/backends/firecracker/create-group-index';
import type { VmRunner } from '../../vm/backends/firecracker/vm-runner';
import { createVmRuntime } from '../../vm/runtime/create-vm-runtime';
import type { VmRuntimeDeps } from '../../vm/runtime/create-vm-runtime';
import type { VmRuntime } from '../../vm/runtime/vm-runtime';
import type { ImpPaths } from '../../vm/storage/build-imp-paths';
import { buildMockHostIdentity } from './build-mock-host-identity';
import { buildStubSleepArtifacts } from './build-stub-sleep-artifacts';
import { buildStubWakeDependencies } from './build-stub-wake-dependencies';
import { createTestVmOperations } from './create-test-vm-operations';

interface TestVmRuntimeOptions {
  readonly runner: VmRunner;
  readonly config: Pick<Config, 'dataDir' | 'firecrackerBin' | 'jailerBin' | 'subnet' | 'portBase'>;
  readonly cgroups: CpuCgroups;
  readonly findPaths: (impId: string) => ImpPaths;
  readonly readImpRows?: VmRuntimeDeps['readImpRows'];
  readonly readLegacyPids?: VmRuntimeDeps['readLegacyPids'];
  readonly readLease?: VmRuntimeDeps['readLease'];
  readonly openLease?: VmRuntimeDeps['openLease'];
  readonly closeLease?: VmRuntimeDeps['closeLease'];
  readonly wake?: VmRuntimeDeps['wake'];
  readonly storage?: VmRuntimeDeps['storage'];
  readonly artifacts?: VmRuntimeDeps['artifacts'];
  readonly copyIdentity?: VmRuntimeDeps['copyIdentity'];
  readonly hasForks?: boolean;
}

export function createTestVmRuntime(options: Readonly<TestVmRuntimeOptions>): VmRuntime {
  const config = options.config;

  return createVmRuntime({
    createDriver: createVmDriver,
    clock: systemClock,
    runner: options.runner,
    backend: createFirecrackerBackend(buildMockHostIdentity()),
    groups: createGroupIndex(config.dataDir),
    cgroups: options.cgroups,
    firecrackerBin: config.firecrackerBin,
    isJailed: config.jailerBin !== null,
    dataDir: config.dataDir,
    findPaths: options.findPaths,
    storage: options.storage ?? buildStubSleepStorage(),
    artifacts: options.artifacts ?? buildStubSleepArtifacts(),
    findAddress: (slot) =>
      deriveSlotAddress(slot, { subnet: config.subnet, portBase: config.portBase, prefix6: null }),
    readLease:
      options.readLease ?? (() => Promise.reject(new Error('this runtime reads no lease'))),
    openLease:
      options.openLease ?? (() => Promise.reject(new Error('this runtime opens no lease'))),
    closeLease:
      options.closeLease ?? (() => Promise.reject(new Error('this runtime closes no lease'))),
    readImpRows: options.readImpRows ?? (() => Promise.resolve(new Map())),
    readLegacyPids: options.readLegacyPids ?? (() => Promise.resolve(new Map())),
    operations: createTestVmOperations(),
    wake: options.wake ?? buildStubWakeDependencies(),
    copyIdentity: options.copyIdentity ?? (() => {}),
    hasForks: options.hasForks ?? false,
  });
}

// a sleep that commits no artifact needs neither
function buildStubSleepStorage(): VmRuntimeDeps['storage'] {
  return {
    openStage: refuse,
    openPart: refuse,
    cloneMemory: refuse,
    removeArtifact: () => Promise.resolve(),
    createImpDisk: refuse,
    removeImpDisk: refuse,
  };
}

function refuse(): Promise<never> {
  return Promise.reject(new Error('this runtime stages no sleep'));
}
