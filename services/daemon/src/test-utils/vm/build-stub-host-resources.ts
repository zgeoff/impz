import type { HostResources } from '../../vm/host/host-resources';

// A host that reads nothing: every VM gives no answer, and every optional reading is absent, as on
// a host that has none of them. A test overrides the readers it cares about.
export function buildStubHostResources(overrides: Partial<HostResources> = {}): HostResources {
  return {
    readVmRam: () => Promise.resolve(null),
    readResidentRam: () => Promise.resolve(null),
    readUnsharedRamMib: () => Promise.resolve(null),
    readVmMemory: () => Promise.resolve({ ramMib: null, rssMib: null }),
    readCpuTicks: () => Promise.resolve(null),
    readHeadroomMib: () => Promise.resolve(0),
    readCpuInfo: () => '',
    readKernel: () => '6.12.0',
    hostCpus: 8,
    cgroups: null,
    memoryLimit: null,
    poolCap: null,
    hostLoad: null,
    threads: null,
    hugePages: null,
    ksm: null,
    ...overrides,
  };
}
