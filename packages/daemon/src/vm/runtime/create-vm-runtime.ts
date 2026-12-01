import { resolve } from 'node:path';
import { getErrorMessage } from '@impz/shared';
import { match } from 'ts-pattern';
import type { SlotAddress } from '../../host-net/net/derive-slot-address';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { CpuCgroups, ImpCgroup } from '../backends/firecracker/cpu-cgroups';
import type { GroupIndex } from '../backends/firecracker/create-group-index';
import type { JailUser } from '../backends/firecracker/create-jails';
import type { InstanceState } from '../backends/firecracker/firecracker-client';
import { readGroupRecord } from '../backends/firecracker/group-record';
import type { GroupRecord } from '../backends/firecracker/group-record';
import { isImpVm } from '../backends/firecracker/start-firecracker';
import type { VmRunner } from '../backends/firecracker/vm-runner';
import type { VmHandle } from '../imps-contract/vm-handle';
import type { ImpPaths } from '../storage/build-imp-paths';
import { NoJailCgroupError } from './no-jail-cgroup-error';
import type { AdoptedVm, VmPhase, VmPlacement, VmRuntime } from './vm-runtime';

// Firecracker answers nothing on GET / while it loads a large snapshot.
const STATE_WAIT_MS = 10_000;
const STATE_RETRY_MS = 250;

export interface ImpRow {
  readonly name: string;
  readonly jailUid: number | null;
}

export interface VmRuntimeDeps {
  readonly runner: VmRunner;
  readonly groups: GroupIndex;
  readonly cgroups: CpuCgroups;
  readonly firecrackerBin: string;
  readonly isJailed: boolean;
  readonly findPaths: (impId: string) => ImpPaths;
  readonly findAddress: (slot: number) => SlotAddress;
  readonly listImpIds: () => readonly string[];

  // the imp whose run directory holds the API socket; null for any other path
  readonly readSocketImpId: (apiSocket: string) => string | null;

  // what the rows of the imps table add to a group record: the name that logs show in place of the
  // ID, and the jail uid of a VM that an older impd started, whose record names none
  readonly readImpRows: () => Promise<ReadonlyMap<string, ImpRow>>;
}

interface Group {
  readonly record: GroupRecord;
  readonly paths: ImpPaths;
  readonly pid: number | null;
  readonly startTicks: number | null;
}

export function createVmRuntime(deps: Readonly<VmRuntimeDeps>): VmRuntime {
  const runner = deps.runner;

  const findGroup = (handle: VmHandle): Group | null => {
    const record = deps.groups.read(handle.vmId);

    return record === null
      ? null
      : {
          record,
          paths: deps.findPaths(record.impId),
          pid: record.vmm?.pid ?? null,
          startTicks: record.vmm?.startTicks ?? null,
        };
  };

  // A pid can come round again: the VM is the live process with the pid, the imp's owner and the
  // start time that the record kept.
  const probeGroupVm = (group: Group): boolean =>
    group.pid !== null &&
    runner.probeVmAlive(group.pid, group.paths) &&
    runner.readVmStartTicks(group.pid) === group.startTicks &&
    isImpVm(runner.readVmOwner(group.pid), group.record.impId, group.record.jailUid);

  const requireGroup = (handle: VmHandle): Group => {
    const group = findGroup(handle);

    if (group === null) {
      throw new Error(`no VM ${handle.vmId} is known`);
    }

    return group;
  };

  const findJail = (placement: VmPlacement): JailUser | null =>
    deps.isJailed && placement.jailUid !== null
      ? { uid: placement.jailUid, gid: placement.jailUid }
      : null;

  const setupCgroup = (placement: VmPlacement): ImpCgroup | null => {
    const cgroup = deps.cgroups.setup(placement.impId, placement.cpu, placement.memoryMib);

    if (cgroup === null && findJail(placement) !== null) {
      throw new NoJailCgroupError();
    }

    return cgroup;
  };

  // the cgroups that setupCgroup made ahead of a wake, which that wake takes
  const preparedCgroups = new Map<string, ImpCgroup | null>();

  const takeCgroup = (placement: VmPlacement): ImpCgroup | null => {
    const prepared = preparedCgroups.get(placement.impId);

    if (prepared === undefined) {
      return setupCgroup(placement);
    }

    preparedCgroups.delete(placement.impId);

    return prepared;
  };

  const readStateWithin = async (paths: ImpPaths): Promise<InstanceState | null> => {
    const deadline = Date.now() + STATE_WAIT_MS;

    for (;;) {
      const state = await runner.readVmState(paths);

      if (state !== null || Date.now() >= deadline) {
        return state;
      }

      await Bun.sleep(STATE_RETRY_MS);
    }
  };

  // The processes of the imp's own socket that its record does not name. A stop of one leaves the
  // mounts of the VM that the record names.
  const listStrays = (group: Group): number[] =>
    runner
      .listVms()
      .filter(
        (vm) =>
          vm.apiSocket === group.paths.apiSocket &&
          vm.pid !== group.pid &&
          isImpVm(vm.owner, group.record.impId, group.record.jailUid),
      )
      .map((vm) => vm.pid);

  const stopStray = async (label: string, pid: number, paths: ImpPaths): Promise<boolean> => {
    try {
      // the handler belongs to the VM of the record, which this stop leaves
      await runner.stopVm(pid, paths, false, true);

      getImpdLogger('imps')
        .with({ imp: label })
        .info('killed a firecracker VM that no record owns');

      return true;
    } catch (error) {
      getImpdLogger('imps')
        .with({ imp: label })
        .warning('could not kill a VM that no record owns: {error}', {
          error: getErrorMessage(error),
        });

      return false;
    }
  };

  const stopStrays = async (
    label: string,
    strays: readonly number[],
    paths: ImpPaths,
  ): Promise<boolean> => {
    const stopped: boolean[] = [];

    for (const stray of strays) {
      const isStopped = await stopStray(label, stray, paths);

      stopped.push(isStopped);
    }

    return stopped.includes(false);
  };

  const adoptImp = async (
    impId: string,
    row: ImpRow | undefined,
    found: ReturnType<VmRunner['listVms']>,
  ) => {
    const label = row?.name ?? impId;
    const paths = deps.findPaths(impId);
    const record = readGroupRecord(paths);
    const jailUid = record?.jailUid ?? row?.jailUid ?? null;

    // impd can die before a start writes its pid file, and a retried start leaves two VMs, so the
    // socket's processes count as well.
    const pids = new Set(
      found
        .filter((vm) => vm.apiSocket === paths.apiSocket && isImpVm(vm.owner, impId, jailUid))
        .map((vm) => vm.pid),
    );

    const filed = runner.readPid(paths);

    if (
      filed !== null &&
      runner.probeVmAlive(filed, paths) &&
      isImpVm(runner.readVmOwner(filed), impId, jailUid)
    ) {
      pids.add(filed);
    }

    const recorded = record?.vmm?.pid;
    const sorted = [...pids].toSorted((left, right) => left - right);
    const primary = pickPrimary(sorted, [recorded, filed]);

    if (primary === undefined) {
      return null;
    }

    const handle = runner.adoptVm(paths, primary, jailUid);

    // the VM exited since it was listed
    if (handle === null) {
      return null;
    }

    const strays = sorted.filter((pid) => pid !== primary);

    const hasLiveStrays = await stopStrays(label, strays, paths);

    runner.watchUffdHandler(primary, paths);

    const state = await readStateWithin(paths);

    const adopted: AdoptedVm = {
      handle,
      impId,
      phase: pickPhase(state),
      resume: () => resumeVm(label, primary, paths),
      pid: primary,
      hasStrays: strays.length > 0,
      hasLiveStrays,
      finishWake: () => runner.finishWake(paths),
    };

    return adopted;
  };

  // The reconciler resumes a paused VM only once the row of its imp says a guest may run: a cut
  // sleep or a cut wake leaves its seal landing before the guest runs.
  const resumeVm = async (label: string, pid: number, paths: ImpPaths): Promise<VmPhase> => {
    try {
      await runner.resumeVm(pid, paths);

      getImpdLogger('imps').with({ imp: label }).info('resumed the VM a cut sleep left paused');

      return 'running';
    } catch (error) {
      getImpdLogger('imps')
        .with({ imp: label })
        .warning('could not resume its paused VM: {error}', { error: getErrorMessage(error) });

      return 'paused';
    }
  };

  return {
    traits: {
      vmm: 'firecracker',
      hasDiffMemory: true,
      hasHugePages: true,
      hasJail: true,
      isRestoreStrict: false,
    },
    bootVm: async (plan) => {
      const { slot, cpu, memoryMib, jailUid, ...rest } = plan;
      const placement = { impId: plan.impId, slot, cpu, memoryMib, jailUid };
      const cgroup = setupCgroup(placement);

      return await runner.startVm({
        ...rest,
        memoryMib,
        firecrackerBin: deps.firecrackerBin,
        paths: deps.findPaths(plan.impId),
        address: deps.findAddress(slot),
        cgroup,
        jail: findJail(placement),
      });
    },
    setupCgroup: (placement) => {
      preparedCgroups.set(placement.impId, setupCgroup(placement));
    },
    wakeVm: async (plan) => {
      const cgroup = takeCgroup(plan);

      return await runner.wakeVm({
        firecrackerBin: deps.firecrackerBin,
        paths: deps.findPaths(plan.impId),
        cgroup,
        jail: findJail(plan),
        readOnlyFiles: plan.readOnlyFiles,
        ...(plan.hugePages !== undefined && { hugePages: plan.hugePages }),
      });
    },
    sleepVm: async (handle, plan) => {
      const group = requireGroup(handle);
      const cgroup = deps.cgroups.setup(plan.impId, plan.cpu, plan.memoryMib);

      if (group.pid === null) {
        throw new Error(`VM ${handle.vmId} has no firecracker process`);
      }

      const timings = await runner.sleepVm(group.pid, group.paths, cgroup, plan.target);

      // a wake builds the jail again, and a failed removal must not fail a sleep that landed
      await runner.removeJail(group.paths).catch((error: unknown) => {
        getImpdLogger('jail').warning('jail {impId}: {error}', {
          impId: plan.impId,
          error: getErrorMessage(error),
        });
      });

      return timings;
    },
    removeJail: (impId) => runner.removeJail(deps.findPaths(impId)),
    stopVm: async (handle, options) => {
      const group = findGroup(handle);

      if (group === null) {
        return;
      }

      const failures: unknown[] = [];

      const collectFailure = (error: unknown): void => {
        failures.push(error);
      };

      // every process gets its stop, so one survivor leaves no other process of the group running
      for (const stray of listStrays(group)) {
        await runner.stopVm(stray, group.paths, options.isGraceful, true).catch(collectFailure);
      }

      // a recycled pid that a jail forged is alive, but it is not this imp's VM, and its stop
      // would kill another jail's process
      await (
        group.pid !== null && probeGroupVm(group)
          ? runner.stopVm(group.pid, group.paths, options.isGraceful)
          : runner.releaseVm(group.paths)
      ).catch(collectFailure);

      // the jail and the record stay while a process survives, so the next stop finds the group
      if (failures.length > 0) {
        throw failures[0];
      }

      await runner.removeJail(group.paths);

      // the record goes last, so a stop whose teardown failed finds its group again
      deps.groups.remove(group.paths);
    },
    adoptVms: async () => {
      const found = runner.listVms();

      // a VM whose imp has no row and no directory still shows in the process scan
      const impIds = new Set(deps.listImpIds());

      for (const vm of found) {
        const impId = deps.readSocketImpId(vm.apiSocket);

        if (impId !== null && isImpVm(vm.owner, impId, null)) {
          impIds.add(impId);
        }
      }

      const rows = await deps.readImpRows();

      // a jail whose imp has no row is an orphan, whether or not the imp's directory remains
      for (const impId of await runner.removeOrphanJails(new Set(rows.keys()))) {
        getImpdLogger('jail').info('removed the jail of imp {impId}: no imp has that id', {
          impId,
        });
      }

      const adopted = await Promise.all(
        [...impIds].map((impId) => adoptImp(impId, rows.get(impId), found)),
      );

      return adopted.filter((vm) => vm !== null);
    },
    probeVm: (handle) => {
      const group = findGroup(handle);

      return Promise.resolve(group !== null && probeGroupVm(group));
    },
    probeAgent: (handle, deadlineMs) => {
      const group = findGroup(handle);

      return group === null
        ? Promise.resolve(false)
        : runner.probeAgentReady(group.paths, deadlineMs);
    },
    readGuestUptimeMs: (handle) => {
      const group = findGroup(handle);

      return group === null ? Promise.resolve(null) : runner.readGuestUptimeMs(group.paths);
    },
    growDisk: (handle, bytes) => runner.growDrive(requireGroup(handle).paths, bytes),
    hotplug: {
      readGuestMemory: (handle) => runner.readGuestMemory(requireGroup(handle).paths),
      requestPluggedMib: (handle, mib) => runner.requestPluggedMib(requireGroup(handle).paths, mib),
    },
    templates: {
      create: (plan) => runner.createTemplateVm(plan),
      restore: (plan) => {
        const cgroup = setupCgroup(plan);
        const paths = deps.findPaths(plan.impId);

        return runner.loadTemplateVm({
          firecrackerBin: deps.firecrackerBin,
          paths,
          vmstate: plan.vmstate,
          memFile: plan.memFile,
          hugePages: plan.hugePages,
          systemDrivePath: plan.systemDrivePath,
          placeholderPath: plan.placeholderPath,
          jail: findJail(plan),
          diskPath: resolve(paths.disk),
          tap: deps.findAddress(plan.slot).tap,
          cgroup,
          diskReady: plan.diskReady,
          claim: plan.claim,
        });
      },
    },
  };
}

// the process that the record names, then the one the pid file names, then the oldest
function pickPrimary(pids: readonly number[], named: readonly (number | null | undefined)[]) {
  return named.find((pid) => pid !== null && pid !== undefined && pids.includes(pid)) ?? pids[0];
}

function pickPhase(state: InstanceState | null): VmPhase {
  return match(state)
    .with(null, () => 'unresponsive' as const)
    .with('Not started', () => 'launched' as const)
    .with('Running', () => 'running' as const)
    .with('Paused', () => 'paused' as const)
    .exhaustive();
}
