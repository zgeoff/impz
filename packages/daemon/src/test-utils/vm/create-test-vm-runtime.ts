import type { Config } from '../../config';
import { deriveSlotAddress } from '../../host-net/net/derive-slot-address';
import type { CpuCgroups } from '../../vm/backends/firecracker/cpu-cgroups';
import { createGroupIndex } from '../../vm/backends/firecracker/create-group-index';
import type { VmRunner } from '../../vm/backends/firecracker/vm-runner';
import { createVmRuntime } from '../../vm/runtime/create-vm-runtime';
import type { VmRuntimeDeps } from '../../vm/runtime/create-vm-runtime';
import type { VmRuntime } from '../../vm/runtime/vm-runtime';
import type { ImpPaths } from '../../vm/storage/build-imp-paths';
import { readImpIds, readSocketImpId } from '../../vm/storage/read-imp-ids';

interface TestVmRuntimeOptions {
  readonly runner: VmRunner;
  readonly config: Pick<Config, 'dataDir' | 'firecrackerBin' | 'jailerBin' | 'subnet' | 'portBase'>;
  readonly cgroups: CpuCgroups;
  readonly findPaths: (impId: string) => ImpPaths;
  readonly readImpRows?: VmRuntimeDeps['readImpRows'];
}

export function createTestVmRuntime(options: Readonly<TestVmRuntimeOptions>): VmRuntime {
  const config = options.config;

  return createVmRuntime({
    runner: options.runner,
    groups: createGroupIndex(config.dataDir),
    cgroups: options.cgroups,
    firecrackerBin: config.firecrackerBin,
    isJailed: config.jailerBin !== null,
    findPaths: options.findPaths,
    findAddress: (slot) =>
      deriveSlotAddress(slot, { subnet: config.subnet, portBase: config.portBase, prefix6: null }),
    listImpIds: () => readImpIds(config.dataDir),
    readSocketImpId: (apiSocket) => readSocketImpId(config.dataDir, apiSocket),
    readImpRows: options.readImpRows ?? (() => Promise.resolve(new Map())),
  });
}
