import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { getErrorMessage } from '@impz/shared';
import invariant from 'tiny-invariant';
import type { SlotAddress } from '../../host-net/net/derive-slot-address';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { CpuCgroups, ImpCgroup } from '../backends/firecracker/cpu-cgroups';
import type { GroupIndex } from '../backends/firecracker/create-group-index';
import type { JailUser } from '../backends/firecracker/create-jails';
import { createVsockDial } from '../backends/firecracker/create-vsock-dial';
import { readGroupRecord } from '../backends/firecracker/group-record';
import { createMarks } from '../backends/firecracker/setup-vm';
import { isImpVm } from '../backends/firecracker/start-firecracker';
import type { StartedVm, VmRunner } from '../backends/firecracker/vm-runner';
import type { VmBackend } from '../backends/vm-backend';
import { buildFirecrackerHandle, buildVmId } from '../imps-contract/vm-handle';
import type { VmHandle } from '../imps-contract/vm-handle';
import { VmSurvivedError } from '../imps-contract/vm-survived-error';
import type { ImpPaths } from '../storage/build-imp-paths';
import { readImpIds, readSocketImpId } from '../storage/read-imp-ids';
import { buildImpVmPaths } from '../storage/vm-paths';
import type { ImpVmPaths } from '../storage/vm-paths';
import { BootResultSchema } from './boot-params';
import type { BootParams } from './boot-params';
import { createBootOperation } from './create-boot-operation';
import { createGroupFinder } from './create-group-finder';
import { makeWakeVm } from './make-wake-vm';
import { NoJailCgroupError } from './no-jail-cgroup-error';
import { pickPhase } from './pick-phase';
import { STATE_WAIT_MS, readStateWithin } from './read-state-within';
import type { VmOperations } from './vm-operations';
import type { AdoptedVm, RunningVm, VmPhase, VmPlacement, VmRuntime } from './vm-runtime';
import { createVmSteps } from './vm-steps';

interface ImpRow {
  readonly name: string;
  readonly jailUid: number | null;
}

export interface VmRuntimeDeps {
  readonly runner: VmRunner;
  readonly backend: VmBackend;
  readonly groups: GroupIndex;
  readonly cgroups: CpuCgroups;
  readonly firecrackerBin: string;
  readonly isJailed: boolean;
  readonly dataDir: string;
  readonly findPaths: (impId: string) => ImpPaths;
  readonly findAddress: (slot: number) => SlotAddress;

  // what the rows of the imps table add to a group record: the name that logs show in place of the
  // ID, and the jail uid of a VM that an older impd started, whose record names neither
  readonly readImpRows: () => Promise<ReadonlyMap<string, ImpRow>>;

  // the pid that an older impd kept in the row of each running imp, by imp ID, for the adoption to
  // match against the VM it finds: only this runtime reads it
  readonly readLegacyPids: () => Promise<ReadonlyMap<string, number>>;

  // how long a VM that does not answer counts as loading, before its phase is unresponsive
  readonly stateWaitMs?: number;

  // the durable work that a boot runs as
  readonly operations: VmOperations;
}

export function createVmRuntime(deps: Readonly<VmRuntimeDeps>): VmRuntime {
  const runner = deps.runner;
  const findVmPaths = (impId: string): ImpVmPaths => buildImpVmPaths(deps.findPaths(impId));

  // a VM's run directory exists before its first launch
  const prepareLaunchPaths = (impId: string): ImpVmPaths => {
    const paths = findVmPaths(impId);

    mkdirSync(paths.runDir, { recursive: true });

    return paths;
  };

  const finder = createGroupFinder({ runner, groups: deps.groups, findVmPaths });
  const findGroup = finder.findGroup;
  const requireGroup = finder.requireGroup;
  const stateWaitMs = deps.stateWaitMs ?? STATE_WAIT_MS;

  const steps = createVmSteps({
    runner,
    groups: deps.groups,
    findVmPaths,
    prepareLaunchPaths,
    stateWaitMs,
  });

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

  // the disks that a live boot's caller is still creating, by imp ID. Nothing is pending after a
  // restart, which a boot cut by one fails anyway.
  const pendingDisks = new Map<string, Promise<unknown>>();

  const boot = createBootOperation({
    steps,
    groups: deps.groups,
    firecrackerBin: deps.firecrackerBin,
    findVmPaths,
    findGroup,
    findAddress: deps.findAddress,
    describeFailure: runner.describeFailure,
    setupCgroup: takeCgroup,
    findJail,
    awaitDisk: (impId) => pendingDisks.get(impId) ?? Promise.resolve(),
  });

  const operations = deps.operations.createRunner([boot.definition]);

  const stopStray = async (label: string, pid: number, paths: ImpVmPaths): Promise<boolean> => {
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
    paths: ImpVmPaths,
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
    legacyPid: number | undefined,
    found: ReturnType<VmRunner['listVms']>,
  ) => {
    const label = row?.name ?? impId;
    const paths = findVmPaths(impId);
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

    const state = await readStateWithin(runner, paths, stateWaitMs);

    const adopted: AdoptedVm = {
      handle,
      impId,
      phase: pickPhase(state),
      resume: () => resumeVm(label, primary, paths),
      hasStrays: strays.length > 0,
      hasLiveStrays,
      isNamedByLegacyRow: legacyPid === primary,
      adoptCgroup: (placement) => {
        deps.cgroups.adopt(impId, primary, placement.cpu, placement.memoryMib);
      },
      wake: async (admit) => {
        await admit();

        // the guest runs only after admission has its RAM
        if (adopted.phase === 'paused' && (await resumeVm(label, primary, paths)) !== 'running') {
          throw new Error('it stays paused');
        }

        return runner.finishWake(paths);
      },
    };

    return adopted;
  };

  // The reconciler resumes a paused VM only once the row of its imp says a guest may run: a cut
  // sleep or a cut wake leaves its seal landing before the guest runs.
  const resumeVm = async (label: string, pid: number, paths: ImpVmPaths): Promise<VmPhase> => {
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

  // A pause that landed, or a snapshot that failed, leaves the VM paused: it resumes with its limit
  // back, or dies when it cannot.
  const recoverFromFailedSleep = async (handle: VmHandle, cgroup: ImpCgroup | null) => {
    try {
      await steps.resume(handle);

      cgroup?.applyLimit();
    } catch {
      await steps.stop(handle, { isGraceful: false }).catch(() => {});
    }
  };

  const failWake = async (
    handle: VmHandle,
    error: unknown,
    cgroup: ImpCgroup | null,
  ): Promise<unknown> => {
    const group = requireGroup(handle);
    const failure = runner.describeFailure(group.paths, error, 'wake');
    const failures: unknown[] = [];

    // the record stays until nothing of the group is left, since it names what a later stop tries
    await steps.stop(handle, { isGraceful: false }).catch((stopError: unknown) => {
      failures.push(stopError);
    });

    cgroup?.applyLimit();

    // a VM that will not die may hold the disk, so the wake does not fail into a cold boot, and
    // the error carries the group's ID whichever process survived
    const survivor = failures.find((caught) => caught instanceof VmSurvivedError);

    if (survivor !== undefined) {
      return new VmSurvivedError(
        survivor.pid,
        `wake failed: ${failure.reason}; ${survivor.message}`,
        handle.vmId,
      );
    }

    if (failures.length > 0) {
      return failures[0];
    }

    deps.groups.remove(group.paths);

    return new Error(`wake failed: ${failure.reason}\n${failure.logTail}`, { cause: error });
  };

  // what the finished operation says: the VM, or the error of the step that ended the boot
  const readBootOutcome = async (operationId: string, params: BootParams): Promise<RunningVm> => {
    const operation = await deps.operations.readOperation(operationId);

    invariant(operation !== null, `the boot operation ${operationId} has no row`);

    if (operation.state === 'succeeded') {
      const guest = BootResultSchema.parse(operation.result);

      return {
        handle: buildFirecrackerHandle(params.vmId),
        hugePages: params.hugePages ?? 'None',
        firecrackerVersion: guest.firecrackerVersion,
        agentVersion: guest.agentVersion,
        timings: boot.readTimings(operationId),
        guestSteps: guest.guestSteps ?? undefined,
        identityReset: guest.identityReset ?? undefined,
        bootId: guest.bootId ?? undefined,
      };
    }

    const message = operation.error?.message ?? `the boot ended ${operation.state}`;

    // an undo that failed to stop the VM leaves the operation open: the group may hold the disk
    if (operation.state === 'running') {
      const survivor = boot.findSurvivor(operationId);
      const pid = findGroup(buildFirecrackerHandle(params.vmId))?.pid ?? 0;

      throw survivor ?? new VmSurvivedError(pid, message, params.vmId);
    }

    throw boot.findFailure(operationId) ?? new Error(message);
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
      // a jailed VM that can have no cgroup is refused before an operation is queued, and the
      // launch step takes the cgroup that this made
      preparedCgroups.set(plan.impId, setupCgroup(plan));

      const params: BootParams = {
        vmId: buildVmId(),
        impId: plan.impId,
        slot: plan.slot,
        cpu: { limit: plan.cpu.limit, weight: plan.cpu.weight },
        memoryMib: plan.memoryMib,
        jailUid: plan.jailUid,
        readOnlyFiles: [plan.kernelPath, plan.systemDrivePath],
        purpose: 'boot',
        arch: plan.arch,
        kernelPath: plan.kernelPath,
        systemDrivePath: plan.systemDrivePath,
        hostname: plan.hostname,
        vcpus: plan.vcpus,
        maxMemoryMib: plan.maxMemoryMib,
        hugePages: plan.hugePages ?? null,
        dns: [...plan.dns],
        isIdentityReset: plan.isIdentityReset,
      };

      if (plan.diskReady !== undefined) {
        pendingDisks.set(plan.impId, plan.diskReady);
      }

      try {
        const queued = await operations.start(boot.definition, {
          params,
          principal: 'impd',
          targetId: plan.impId,
          parentId: null,
          retryKey: null,
        });

        try {
          await operations.run(queued.operationId);

          return await readBootOutcome(queued.operationId, params);
        } finally {
          boot.removeRecords(queued.operationId);
        }
      } finally {
        pendingDisks.delete(plan.impId);
        preparedCgroups.delete(plan.impId);
      }
    },
    setupCgroup: (placement) => {
      preparedCgroups.set(placement.impId, setupCgroup(placement));
    },
    wakeVm: makeWakeVm({
      steps,
      backend: deps.backend,
      findPaths: deps.findPaths,
      firecrackerBin: deps.firecrackerBin,
      findJail,
      findGroup,
      takeCgroup,
      failWake,
    }),
    readHostIdentity: deps.backend.readHostIdentity,
    findIncompatibility: deps.backend.findIncompatibility,
    sleepVm: async (handle, plan) => {
      const group = requireGroup(handle);
      const cgroup = deps.cgroups.setup(plan.impId, plan.cpu, plan.memoryMib);

      if (group.pid === null) {
        throw new Error(`VM ${handle.vmId} has no firecracker process`);
      }

      // a VM that cannot be read is refused before anything changes
      await steps.checkMemory(handle);

      const timer = createMarks();

      cgroup?.liftLimit();

      // a pause that times out may still land: resume or kill either way
      try {
        const base = await steps.copyMemoryBase(handle, plan.target);

        if (Object.keys(base.timings).length > 0) {
          timer.addMarks(base.timings);
        }

        await steps.pause(handle);

        timer.setMark('pause');

        await steps.writeMemory(handle, plan.target, base.snapshotType);

        timer.setMark('snapshot');
      } catch (error) {
        await recoverFromFailedSleep(handle, cgroup);

        throw error;
      }

      await steps.stop(handle, { isGraceful: false });

      timer.setMark('kill');

      // the VM is gone, so its record goes whether or not the snapshot lands in place
      try {
        const committed = await steps.commitMemory(handle, plan.target);

        timer.addMarks(committed);
      } finally {
        deps.groups.remove(group.paths);
      }

      // a wake builds the jail again, and a failed removal must not fail a sleep that landed
      await runner.removeJail(group.paths).catch((error: unknown) => {
        getImpdLogger('jail').warning('jail {impId}: {error}', {
          impId: plan.impId,
          error: getErrorMessage(error),
        });
      });

      return timer.marks;
    },
    removeJail: (impId) => runner.removeJail(findVmPaths(impId)),
    stopVm: async (handle, options) => {
      const group = findGroup(handle);

      if (group === null) {
        return;
      }

      await steps.stop(handle, options);
      await runner.removeJail(group.paths);

      // the record goes last, so a stop whose teardown failed finds its group again
      deps.groups.remove(group.paths);
    },
    adoptVms: async () => {
      const found = runner.listVms();

      // a VM whose imp has no row and no directory still shows in the process scan
      const impIds = new Set(readImpIds(deps.dataDir));

      for (const vm of found) {
        const impId = readSocketImpId(deps.dataDir, vm.apiSocket);

        if (impId !== null && isImpVm(vm.owner, impId, null)) {
          impIds.add(impId);
        }
      }

      const rows = await deps.readImpRows();
      const legacyPids = await deps.readLegacyPids();

      // a jail whose imp has no row is an orphan, whether or not the imp's directory remains
      for (const impId of await runner.removeOrphanJails(new Set(rows.keys()))) {
        getImpdLogger('jail').info('removed the jail of imp {impId}: no imp has that id', {
          impId,
        });
      }

      const adopted = await Promise.all(
        [...impIds].map((impId) => adoptImp(impId, rows.get(impId), legacyPids.get(impId), found)),
      );

      return adopted.filter((vm) => vm !== null);
    },
    dialAgent: (handle) => ({
      connect: async (port, signal) => {
        const stream = await createVsockDial(requireGroup(handle).paths).connect(port, signal);

        return stream;
      },
    }),
    probeVm: (handle) => {
      const group = findGroup(handle);

      return Promise.resolve(group !== null && finder.probeGroupVm(group));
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
      restore: async (plan) => {
        const cgroup = setupCgroup(plan);
        const paths = prepareLaunchPaths(plan.impId);

        const started = await runner.loadTemplateVm({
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

        return toRunningVm(started);
      },
    },
  };
}

// the process that the record names, then the one the pid file names, then the oldest
function pickPrimary(pids: readonly number[], named: readonly (number | null | undefined)[]) {
  return named.find((pid) => pid !== null && pid !== undefined && pids.includes(pid)) ?? pids[0];
}

function toRunningVm(started: StartedVm): RunningVm {
  const { pid: _pid, ...running } = started;

  return running;
}
