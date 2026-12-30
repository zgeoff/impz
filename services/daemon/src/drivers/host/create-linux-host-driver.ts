import type { HostDriver, VmLimits } from '../../core/drivers/host/types';
import { createLinuxHostResources } from '../../vm/host/create-linux-host-resources';
import type { LinuxHostResourcesOptions } from '../../vm/host/create-linux-host-resources';
import type { HostResources } from '../../vm/host/host-resources';
import { buildFirecrackerHandle } from '../../vm/imps-contract/vm-handle';
import type { VmHandle } from '../../vm/imps-contract/vm-handle';

type NetworkReader = () => { readonly rxBytes: number; readonly txBytes: number } | null;

export function createLinuxHostDriver(options: Readonly<LinuxHostResourcesOptions>) {
  const linux = createLinuxHostResources(options);
  const cgroups = options.cgroups;

  const driver = {
    readVmMemory: async (vmID, how) => {
      const read = how === 'cheap' ? linux.readResidentRam : linux.readVmRam;

      const memory = await read(buildFirecrackerHandle(vmID));

      return memory === null ? null : { ramMib: memory.ramMib, poolMib: memory.hugetlbMib };
    },
    readPoolMib: linux.hugePages.readPool,
    capPoolMib: linux.poolCap?.setMib ?? null,
    readOomKills: cgroups.readOomKills,
  } satisfies Pick<HostDriver, 'readVmMemory' | 'readPoolMib' | 'capPoolMib' | 'readOomKills'>;

  const forVM = (vmID: string) =>
    ({
      setLimits: async (id: string, limits: VmLimits) => {
        const written = await linux.readFromVm(buildFirecrackerHandle(vmID), false, (vm) => {
          if (vm.impId !== id) {
            return false;
          }

          if (!cgroups.probeExclusive(id, vm.pid, vm.pageHandler)) {
            throw new Error(`No CPU cgroup exclusively owned by VM ${vmID} for ${id}`);
          }

          cgroups.writeLimits(id, vm.pid, {
            limit: limits.cpuLimit,
            weight: limits.cpuWeight,
            memoryMib: limits.memoryMib,
            pageHandler: vm.pageHandler,
          });

          return true;
        });

        if (!written) {
          throw new Error(`Cannot set limits for ${id}: VM ${vmID} is no longer running`);
        }
      },
    }) satisfies Pick<HostDriver, 'setLimits'>;

  const readSample: NonNullable<HostResources['readUsage']> = (vmID, impID, readNetwork) => {
    const handle = buildFirecrackerHandle(vmID);

    return linux.readFromVm(handle, null, async (vm) => {
      if (vm.impId !== impID) {
        return null;
      }

      const stat = cgroups.readCpuStat(impID, vm.pid);
      const ticks = stat === null ? await linux.readCpuTicks(handle) : null;
      const tickMs = ticks === null ? null : ticks * 10;
      const cpuMs = stat === null ? tickMs : stat.usageUsec / 1000;

      if (cpuMs === null || !Number.isFinite(cpuMs)) {
        return null;
      }

      const bytes = readNetwork();

      return {
        cpuMs,
        throttledMs: stat === null ? 0 : stat.throttledUsec / 1000,
        source: stat === null ? ('ticks' as const) : ('cgroup' as const),
        network:
          bytes !== null && Number.isFinite(bytes.rxBytes) && Number.isFinite(bytes.txBytes)
            ? bytes
            : null,
      };
    });
  };

  const bindUsage = (impID: string, readNetwork: NetworkReader): Pick<HostDriver, 'readUsage'> => ({
    readUsage: async (vmID) => {
      const sample = await readSample(vmID, impID, readNetwork);

      if (sample === null || sample.network === null) {
        return null;
      }

      return {
        cpuMs: sample.cpuMs,
        throttledMs: sample.throttledMs,
        receivedBytes: sample.network.rxBytes,
        sentBytes: sample.network.txBytes,
      };
    },
  });

  const readRam = async (handle: VmHandle, how: 'cheap' | 'exact') => {
    if (handle.vmm !== 'firecracker') {
      return null;
    }

    const memory = await driver.readVmMemory(handle.vmId, how);

    return memory === null ? null : { ramMib: memory.ramMib, hugetlbMib: memory.poolMib };
  };

  const resources: HostResources = {
    ...linux,
    readVmRam: (handle) => readRam(handle, 'exact'),
    readResidentRam: (handle) => readRam(handle, 'cheap'),
    hugePages: { ...linux.hugePages, readPool: driver.readPoolMib },
    cgroups: { ...cgroups, readOomKills: driver.readOomKills },
    setLimits: (id, vmID, cpu) =>
      forVM(vmID).setLimits(id, { cpuLimit: cpu.limit, cpuWeight: cpu.weight }),
  };

  const readUsage = (vmID: string, impID: string, readNetwork: NetworkReader) =>
    bindUsage(impID, readNetwork).readUsage(vmID);

  return { driver, resources, readUsage, readSample, forVM };
}
