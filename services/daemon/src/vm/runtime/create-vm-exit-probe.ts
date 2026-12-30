import { basename, dirname } from 'node:path';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { CpuCgroups } from '../backends/firecracker/cpu-cgroups';
import type { GroupIndex } from '../backends/firecracker/create-group-index';
import { readGroupRecord } from '../backends/firecracker/group-record';
import type { GroupProcess } from '../backends/firecracker/group-record';
import { isPossibleImpVm, readPidFile } from '../backends/firecracker/start-firecracker';
import type { VmRunner } from '../backends/firecracker/vm-runner';
import { BUILD_JAIL_ID } from '../storage/constants';
import { buildVmPaths } from '../storage/vm-paths';
import type { RuntimeDriver } from './vm-steps';

interface ExitProbeDeps {
  readonly scan: RuntimeDriver['scan'];
  readonly groups: GroupIndex;
  readonly readStartTicks: VmRunner['readVmStartTicks'];
  readonly cgroups: CpuCgroups;
}

export function createVmExitProbe(deps: ExitProbeDeps) {
  const readBuildStart = (pid: number, apiSocket: string): number | null => {
    const before = deps.readStartTicks(pid, true);

    if (before === null || before <= 0) {
      return null;
    }

    const confirmed = deps
      .scan(true)
      .processes.some((process) => process.pid === pid && process.apiSocket === apiSocket);

    return confirmed && deps.readStartTicks(pid, true) === before ? before : null;
  };

  const readBuildProcesses = (
    vmID: string,
    apiSocket: string,
    processes: readonly GroupProcess[],
    sightings: ReturnType<RuntimeDriver['scan']>['processes'],
  ): readonly GroupProcess[] => {
    if (processes.every((process) => process.startTicks > 0)) {
      return processes;
    }

    const known = new Map(
      processes
        .filter((process) => process.startTicks > 0)
        .map((process) => [process.pid, process.startTicks]),
    );

    const work = dirname(dirname(apiSocket));
    const paths = { ...buildVmPaths(work), impId: BUILD_JAIL_ID };
    const group = readGroupRecord(paths, true);
    const recorded = group?.vmm ?? null;
    const fromInventory = deps.groups.readSighting(vmID);

    return processes.map((process) => {
      if (process.startTicks > 0) {
        return process;
      }

      const pid = process.pid;
      const sighted = sightings.some((entry) => entry.pid === pid && entry.apiSocket === apiSocket);

      const savedStart =
        recorded?.pid === pid && recorded.startTicks > 0 ? recorded.startTicks : null;

      const observedStart = savedStart === null && sighted ? readBuildStart(pid, apiSocket) : null;
      const hintedStart = known.get(pid);

      const matchesInventory =
        fromInventory?.pid === pid &&
        fromInventory.apiSocket === apiSocket &&
        fromInventory.startTicks === hintedStart;

      const startTicks = savedStart ?? observedStart ?? hintedStart ?? null;

      if (startTicks === null) {
        return process;
      }

      const vmm = { pid, startTicks };
      const name = basename(work);

      // A later daemon can reap this work even if its PID was reused before cleanup ran.
      if (
        (observedStart !== null || matchesInventory) &&
        name.startsWith('.build-') &&
        paths.apiSocket === apiSocket &&
        (recorded === null || (recorded.pid === pid && recorded.startTicks <= 0)) &&
        readPidFile(paths.pidFile, true) === pid
      ) {
        deps.groups.write(paths, {
          ...(group ?? {
            impId: BUILD_JAIL_ID,
            vmId: vmID === '' || vmID.startsWith('process:') ? `legacy-template:${name}` : vmID,
            apiSocket,
            jailUid: null,
            jailer: null,
            pageHandler: null,
          }),
          vmm,
        });
      }

      return vmm;
    });
  };

  return (
    vmID: string,
    impID: string,
    apiSocket: string,
    buildProcesses?: readonly GroupProcess[],
  ): boolean => {
    try {
      const record =
        buildProcesses === undefined ? deps.groups.read(vmID) : deps.groups.readCurrent(vmID);

      const scan = deps.scan(true);

      // A build has its own socket and saved process evidence. A sighting on another socket
      // cannot keep its memory held.
      if (
        buildProcesses === undefined &&
        (scan.strays.some((stray) => isPossibleImpVm(stray, impID, apiSocket)) ||
          scan.vms.some((vm) => vm.vmID === vmID && vmID.startsWith('process:')))
      ) {
        return false;
      }

      const witnessed =
        buildProcesses === undefined
          ? []
          : readBuildProcesses(vmID, apiSocket, buildProcesses, scan.processes);

      const processes = [record?.vmm, record?.pageHandler, ...witnessed];

      if (
        processes.some((process) => {
          if (process === null || process === undefined) {
            return false;
          }

          const ticks = deps.readStartTicks(process.pid, true);

          return ticks !== null && (process.startTicks <= 0 || ticks === process.startTicks);
        })
      ) {
        return false;
      }

      const siblings = deps.groups
        .list()
        .filter(
          (entry) =>
            entry.vmId !== vmID &&
            entry.impId === impID &&
            !entry.stopped &&
            (buildProcesses === undefined || entry.apiSocket !== apiSocket),
        );

      if (
        deps.cgroups.isEnforced &&
        !deps.cgroups.probeExclusive(impID, null) &&
        !siblings.some(
          (entry) =>
            entry.vmm !== null &&
            entry.vmm.startTicks === deps.readStartTicks(entry.vmm.pid, true) &&
            deps.cgroups.probeExclusive(impID, entry.vmm.pid, entry.pageHandler),
        )
      ) {
        return false;
      }

      return !scan.processes.some(
        (process) =>
          process.apiSocket === apiSocket &&
          !siblings.some(
            (entry) =>
              entry.apiSocket === apiSocket &&
              entry.vmm?.pid === process.pid &&
              entry.vmm.startTicks === deps.readStartTicks(process.pid, true),
          ),
      );
    } catch (error) {
      getImpdLogger('imps').warning('could not confirm exit for VM {vmID}: {error}', {
        vmID,
        error: String(error),
      });

      return false;
    }
  };
}
