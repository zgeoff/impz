import { rmSync } from 'node:fs';
import { getErrorMessage } from '@impz/shared';
import type { ImpCgroup } from '../backends/firecracker/cpu-cgroups';
import type { GroupIndex } from '../backends/firecracker/create-group-index';
import type { VmRunner } from '../backends/firecracker/vm-runner';
import { buildFirecrackerHandle } from '../imps-contract/vm-handle';
import { VmSurvivedError } from '../imps-contract/vm-survived-error';
import type { ImpVmPaths } from '../storage/vm-paths';
import { baseLostFile } from './base-lost-file';
import type { createGroupFinder } from './create-group-finder';
import { findSurvivor } from './find-survivor';
import { readBaseLost } from './read-base-lost';
import { removeDeadGroup } from './remove-dead-group';
import { snapshotTypeFile } from './snapshot-type-file';
import type { WakeDependencies } from './types';
import type { SleepingVm, VmPlacement, VmSleeps } from './vm-runtime';
import type { VmSteps } from './vm-steps';

interface VmSleepsDeps {
  readonly steps: VmSteps;
  readonly runner: Pick<VmRunner, 'removeJail'>;
  readonly groups: GroupIndex;
  readonly finder: Pick<
    ReturnType<typeof createGroupFinder>,
    'findGroup' | 'probeSharedSocket' | 'requireGroup'
  >;
  readonly findVmPaths: (impId: string) => ImpVmPaths;
  readonly wake: Pick<WakeDependencies, 'limitGuestMemory'>;

  // sets up the cgroup of a VM that already runs
  readonly setUpLiveCgroup: (placement: VmPlacement, vmID: string) => ImpCgroup | null;
}

export function createVmSleeps(deps: Readonly<VmSleepsDeps>): VmSleeps {
  const steps = deps.steps;

  // The cgroups of the sleeps whose caller waits, by VM ID. A sleep that a restart cut sets the
  // cgroup up again at each step that needs it.
  const cgroups = new Map<string, ImpCgroup | null>();

  const takeCgroup = async (vm: SleepingVm): Promise<ImpCgroup | null> => {
    const held = cgroups.get(vm.vmId);

    if (held !== undefined) {
      return held;
    }

    // the limit allows what the guest held plugged before the setup writes it, so no write sizes it
    // to the base RAM of a guest that holds more
    await deps.wake.limitGuestMemory(vm.impId, vm.vmId, vm.pluggedMib ?? undefined);

    return deps.setUpLiveCgroup(vm, vm.vmId);
  };

  return {
    runForCaller: async (vm, run) => {
      const group = deps.finder.requireGroup(buildFirecrackerHandle(vm.vmId));

      if (group.pid === null) {
        throw new Error(`VM ${vm.vmId} has no firecracker process`);
      }

      cgroups.set(vm.vmId, deps.setUpLiveCgroup(vm, vm.vmId));

      try {
        return await run(group.pid);
      } finally {
        cgroups.delete(vm.vmId);
      }
    },
    checkMemory: (vmID) => steps.checkMemory(buildFirecrackerHandle(vmID)),
    inspect: (vmID) => steps.inspect(buildFirecrackerHandle(vmID)),
    liftLimits: async (vm) => {
      const cgroup = await takeCgroup(vm);

      cgroup?.liftLimit();
      cgroup?.liftMemoryLimit();
    },
    applyLimit: async (vm) => {
      const cgroup = await takeCgroup(vm);

      cgroup?.applyLimit();
    },
    copyMemoryBase: async (vm, target, base) => {
      const handle = buildFirecrackerHandle(vm.vmId);

      // a sleep whose snapshot failed late may have cleared the dirty page log, so it has no memory
      // to build a diff on
      const isBaseLost = await readBaseLost(
        steps,
        handle,
        deps.findVmPaths(vm.impId).snapshotDir,
        base,
      );

      const cloneBase = base === null || isBaseLost ? null : base.clone;

      const copied = await steps.copyMemoryBase(handle, target, cloneBase);

      snapshotTypeFile.write(target, copied.snapshotType);

      return copied;
    },
    pause: (vmID) => steps.pause(buildFirecrackerHandle(vmID)),
    resume: (vmID) => steps.resume(buildFirecrackerHandle(vmID)),
    probeSharedSocket: (vmID) => {
      const group = deps.finder.findGroup(buildFirecrackerHandle(vmID));

      return group !== null && deps.finder.probeSharedSocket(group.pid, group.paths);
    },
    writeMemory: async (vmID, target) => {
      const type = snapshotTypeFile.read(target);

      if (type === null) {
        throw new Error('the type of the snapshot is lost');
      }

      await steps.writeMemory(buildFirecrackerHandle(vmID), target, type);
    },
    loseBase: (impID, artifactId) => {
      baseLostFile.write(deps.findVmPaths(impID).snapshotDir, artifactId);
    },
    stop: async (vmID) => {
      try {
        await steps.stop(buildFirecrackerHandle(vmID), { isGraceful: false, keepOutcome: true });
      } catch (error) {
        const survivor = findSurvivor(error);

        throw new VmSurvivedError(
          survivor?.pid ?? 0,
          survivor?.message ?? getErrorMessage(error),
          vmID,
        );
      }
    },
    probeStopped: (vmID) => deps.groups.readCurrent(vmID)?.stopped === true,
    commitMemory: async (vmID, target, stoppedImpID) => {
      const timings = await steps.commitMemory(buildFirecrackerHandle(vmID), target, stoppedImpID);

      snapshotTypeFile.remove(target);

      return timings;
    },
    removeFiles: (target) => {
      for (const file of [target.vmstate, target.memFile]) {
        rmSync(file, { force: true });
        rmSync(`${file}.new`, { force: true });
      }

      snapshotTypeFile.remove(target);
    },
    removeGroup: async (vmID) => {
      const group = deps.finder.findGroup(buildFirecrackerHandle(vmID));

      if (group !== null) {
        await removeDeadGroup(deps, group.record, group.paths);
      }
    },
    removeRecord: (vmID) => {
      const group = deps.finder.findGroup(buildFirecrackerHandle(vmID));

      if (group !== null) {
        deps.groups.remove(group.paths, group.record);
      }
    },
  };
}
