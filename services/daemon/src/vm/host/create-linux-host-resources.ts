import { readFile } from 'node:fs/promises';
import { availableParallelism, release } from 'node:os';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { readHostLoad } from '../../platform/process/read-host-load';
import { readStartTicks } from '../../platform/process/read-stat-fields';
import { readText } from '../../platform/process/read-text';
import type { CpuCgroups } from '../backends/firecracker/cpu-cgroups';
import type { GroupIndex } from '../backends/firecracker/create-group-index';
import { createGroupIndex } from '../backends/firecracker/create-group-index';
import {
  readHugePagePool,
  readHugePagePoolAsync,
} from '../backends/firecracker/read-huge-page-pool';
import {
  checkGuestMemoryMergeable,
  readKsmHostStats,
  readKsmProfitMib,
} from '../backends/firecracker/read-ksm-host-stats';
import {
  readCpuTicks,
  readHugetlbMibAsync,
  readMappedHugetlbMib,
  readOwnedRamAsync,
  readResidentRamAsync,
  readThreadIds,
  readUnsharedRamMib,
  readVmMemory,
} from '../backends/firecracker/read-vm-memory';
import { probeProcessAlive } from '../backends/firecracker/start-firecracker';
import type { VmHandle } from '../imps-contract/vm-handle';
import type { HostResources } from './host-resources';

export interface LinuxHostResourcesOptions {
  // where the imps' group records are found
  readonly dataDir: string;
  readonly groups?: Pick<GroupIndex, 'read' | 'readSighting'>;
  readonly cgroups: CpuCgroups;

  // percent of a VM's KSM profit that admission counts as headroom; null when KSM is off
  readonly ksmHeadroomPercent: number | null;
  readonly procRoot?: string;
  readonly sysRoot?: string;
}

interface VmProcess {
  readonly pid: number;
  readonly startTicks: number;
  readonly impId: string;
  readonly apiSocket: string;
}

// The readers of a Linux host: /proc, /sys and KSM. A handle names a VM, and the group record that
// the launch wrote gives its pid.
export function createLinuxHostResources(options: Readonly<LinuxHostResourcesOptions>) {
  const procRoot = options.procRoot ?? '/proc';
  const sysRoot = options.sysRoot ?? '/sys';
  const cgroups = options.cgroups;
  const groups = options.groups ?? createGroupIndex(options.dataDir);

  const readProcess = (handle: VmHandle): VmProcess | null => {
    const record = handle.vmm === 'firecracker' ? groups.read(handle.vmId) : null;

    // a pid can come round again, and the start time tells the VM's process from its successor
    if (
      record === null ||
      record.stopped === true ||
      record.vmm === null ||
      !probeProcessAlive(record.vmm.pid, record.apiSocket, procRoot) ||
      readStartTicks(record.vmm.pid, procRoot) !== record.vmm.startTicks
    ) {
      return null;
    }

    return { ...record.vmm, impId: record.impId, apiSocket: record.apiSocket };
  };

  // a VM with no record or no process gives the fallback, and so does one whose process went while
  // the read ran: a pid that came round again would have answered for its successor
  const readFromVm = async <T>(
    handle: VmHandle,
    fallback: T,
    read: (vm: VmProcess) => T | Promise<T>,
  ): Promise<T> => {
    const vm = readProcess(handle);

    if (vm === null) {
      return fallback;
    }

    const value = await read(vm);

    const current = readProcess(handle);

    return current?.pid === vm.pid &&
      current.startTicks === vm.startTicks &&
      current.impId === vm.impId &&
      current.apiSocket === vm.apiSocket
      ? value
      : fallback;
  };

  const readProfitMib = async (handle: VmHandle): Promise<number> => {
    const profitMib = await readFromVm(handle, null, (vm) => readKsmProfitMib(vm.pid, procRoot));

    return profitMib ?? 0;
  };

  const readHugetlbMib = (handle: VmHandle): Promise<number | null> =>
    readFromVm(handle, null, (vm) => readHugetlbMibAsync(vm.pid, vm.apiSocket, procRoot));

  const readRam = async <T>(
    handle: VmHandle,
    read: (pid: number, apiSocket: string, procRoot: string) => Promise<T | null>,
  ) => {
    const seen = handle.vmm === 'firecracker' ? groups.readSighting(handle.vmId) : undefined;

    if (seen === undefined) {
      return readFromVm(handle, null, (vm) => read(vm.pid, vm.apiSocket, procRoot));
    }

    const probeCurrent = () =>
      probeProcessAlive(seen.pid, seen.apiSocket, procRoot) &&
      readStartTicks(seen.pid, procRoot) === seen.startTicks;

    if (!probeCurrent()) {
      return null;
    }

    const memory = await read(seen.pid, seen.apiSocket, procRoot);

    return probeCurrent() ? memory : null;
  };

  const host = {
    readVmRam: (handle) => readRam(handle, readOwnedRamAsync),
    readResidentRam: (handle) => readRam(handle, readResidentRamAsync),
    readUnsharedRamMib: (handle) =>
      readFromVm(handle, null, (vm) => readUnsharedRamMib(vm.pid, vm.apiSocket, procRoot)),
    readVmMemory: (handle) =>
      readFromVm(handle, { ramMib: null, rssMib: null }, (vm) =>
        readVmMemory(vm.pid, vm.apiSocket, procRoot),
      ),
    readCpuTicks: (handle) => readFromVm(handle, null, (vm) => readCpuTicks(vm.pid, procRoot)),

    // KSM reports a VM's profit as negative while its metadata outweighs what it merged
    readHeadroomMib: async (handles) => {
      if (options.ksmHeadroomPercent === null) {
        return 0;
      }

      const profits = await Promise.all(handles.map((handle) => readProfitMib(handle)));

      const profitMib = profits.reduce((sum, mib) => sum + mib, 0);

      return Math.ceil((Math.max(profitMib, 0) * options.ksmHeadroomPercent) / 100);
    },
    readCpuInfo: () => readFile(`${procRoot}/cpuinfo`, 'utf8'),
    readKernel: () => release(),
    hostCpus: availableParallelism(),
    cgroups,
    memoryLimit: cgroups,
    poolCap: cgroups.isPoolCapEnforced
      ? {
          setMib: cgroups.setPoolMib,
          probeCapped: (impId, handle) =>
            readFromVm(handle, false, async (vm) => {
              // read on both sides, so pages that move while the VM is counted hide none
              const beforeMib = cgroups.readPoolMib(impId, vm.pid);

              const heldMib = await readHugetlbMibAsync(vm.pid, vm.apiSocket, procRoot);

              const afterMib = cgroups.readPoolMib(impId, vm.pid);

              return (
                beforeMib !== null &&
                heldMib !== null &&
                afterMib !== null &&
                heldMib <= Math.min(beforeMib, afterMib)
              );
            }),
        }
      : null,
    hostLoad: {
      read: () => readHostLoad({ procRoot, readFile: readText, logger: getImpdLogger('imps') }),
    },
    threads: {
      readThreadIds: (handle) =>
        readFromVm(handle, [], (vm) => readThreadIds(vm.pid, procRoot) ?? []),
    },
    hugePages: {
      readPool: () => readHugePagePool(sysRoot),
      readPoolAsync: () => readHugePagePoolAsync(sysRoot),
      readHugetlbMib,
      readMappedMib: (handle) => readRam(handle, readMappedHugetlbMib),
    },
    ksm: {
      readProfitMib,
      readHostStats: () => readKsmHostStats(),
      checkGuestMerge: (handle) =>
        readFromVm(handle, null, (vm) => checkGuestMemoryMergeable(vm.pid, procRoot)),
    },
  } satisfies HostResources;

  return { ...host, readFromVm };
}
