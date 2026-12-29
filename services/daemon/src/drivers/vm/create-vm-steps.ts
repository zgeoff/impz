import { match } from 'ts-pattern';
import { readGroupRecord } from '../../vm/backends/firecracker/group-record';
import { isImpVm } from '../../vm/backends/firecracker/start-firecracker';
import { buildFirecrackerHandle } from '../../vm/imps-contract/vm-handle';
import { VmSurvivedError } from '../../vm/imps-contract/vm-survived-error';
import { createGroupFinder } from '../../vm/runtime/create-group-finder';
import type { Group } from '../../vm/runtime/create-group-finder';
import { pickPhase } from '../../vm/runtime/pick-phase';
import { STATE_WAIT_MS, readStateWithin } from '../../vm/runtime/read-state-within';
import type { VmSteps, VmStepsDeps } from '../../vm/runtime/vm-steps';
import { scanVms } from './scan-vms';

export function createVmSteps(deps: Readonly<VmStepsDeps>): VmSteps {
  const runner = deps.runner;
  const stateWaitMs = deps.stateWaitMs ?? STATE_WAIT_MS;
  const finder = createGroupFinder(deps);
  const requireGroup = finder.requireLiveGroup;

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

  return {
    launch: async (plan) => {
      const { impId, memory, ...rest } = plan;
      const paths = deps.findVmPaths(impId);
      const previous = readGroupRecord(paths);

      if (previous === null) {
        const pid = runner.readPid(paths);

        if (pid !== null && runner.probeVmAlive(pid, paths, 'legacy')) {
          throw new VmSurvivedError(pid, 'the disk is still in use');
        }
      }

      if (
        previous?.vmId === plan.vmId &&
        previous.stage !== undefined &&
        finder.probeGroupVm(finder.requireGroup(buildFirecrackerHandle(plan.vmId)))
      ) {
        return {};
      }

      const launched = await runner.launch({
        ...rest,
        paths: { ...deps.prepareLaunchPaths(impId), ...memory },
      });

      return launched.timings;
    },
    inspect: async (handle) => {
      const group = finder.findGroup(handle);

      if (group === null) {
        return handle.vmId.startsWith('process:') &&
          scanVms(deps).vms.some((vm) => vm.vmID === handle.vmId)
          ? 'unresponsive'
          : 'gone';
      }

      const identity = finder.readProcessIdentity(group);

      if (
        identity === 'unknown' ||
        (identity === 'owned' && finder.probeSharedSocket(group.pid, group.paths))
      ) {
        return 'unresponsive';
      }

      if (identity === 'gone') {
        const matching = runner
          .listVms()
          .some(
            (vm) =>
              vm.apiSocket === group.paths.apiSocket &&
              (group.pid === null ||
                (group.pid === vm.pid &&
                  (runner.readVmStartTicks(vm.pid) ?? group.startTicks) === group.startTicks)),
          );

        return matching ? 'unresponsive' : 'gone';
      }

      const state = await readStateWithin(
        {
          readVmState: runner.readVmState,
          probeSharedSocket: () => finder.probeSharedSocket(group.pid, group.paths),
        },
        group.paths,
        stateWaitMs,
        deps.clock,
      );

      // the process can exit while the read waits on it
      if (finder.probeSharedSocket(group.pid, group.paths)) {
        return 'unresponsive';
      }

      const after = finder.readProcessIdentity(group);

      if (after === 'unknown') {
        return 'unresponsive';
      }

      if (after === 'gone' || finder.findGroup(handle) === null) {
        return 'gone';
      }

      const phase = pickPhase(state);

      return phase === 'paused' &&
        (group.record.stage === 'loaded' || group.record.stage === 'launched')
        ? 'loaded'
        : phase;
    },
    configureBoot: (handle, config) => {
      const group = requireGroup(handle);

      return runner.configureBoot(group.record, group.paths, config);
    },
    loadMemory: (handle, plan) => {
      const group = requireGroup(handle);

      return runner.loadMemory(group.record, group.paths, plan);
    },
    resume: (handle, options) => {
      const group = requireGroup(handle);

      return runner.resume(group.record, group.paths, options);
    },
    waitForGuest: (handle, expect) => {
      const group = requireGroup(handle);

      return runner.waitForGuest(group.record, group.paths, expect);
    },
    waitForParkedGuest: (handle) => {
      const group = requireGroup(handle);

      return runner.waitForParkedGuest(group.paths);
    },
    claimGuest: (handle, identity) => {
      const group = requireGroup(handle);

      return runner.reidentifyGuest(group.paths, identity);
    },
    claimParkedGuest: (handle, request) => {
      const group = requireGroup(handle);

      return runner.claimParkedGuest(group.record, group.paths, request);
    },
    checkMemory: (handle) => {
      const group = requireGroup(handle);

      runner.checkMemory(group.paths);

      return Promise.resolve();
    },
    readDirtyTracking: (handle) => {
      const group = requireGroup(handle);

      return runner.readDirtyTracking(group.paths);
    },
    copyMemoryBase: (handle, target, cloneBase) => {
      const group = requireGroup(handle);

      return runner.copyMemoryBase(group.paths, target, cloneBase);
    },
    pause: async (handle) => {
      const group = requireGroup(handle);

      if (group.record.stage === 'paused' && (await runner.readVmState(group.paths)) === 'Paused') {
        return;
      }

      await runner.pause(group.record, group.paths);
    },
    writeMemory: (handle, target, snapshotType) => {
      const group = requireGroup(handle);

      return runner.writeMemory(group.paths, target, snapshotType);
    },
    finishMemory: (handle, target, gid) => {
      const group = finder.requireGroup(handle);

      return runner.finishMemory(group.paths, target, gid);
    },
    commitMemory: (handle, target, stoppedImpId) => {
      // Startup can remove a dead VM's group while its forced sleep still owns staged memory.
      if (stoppedImpId !== undefined && finder.findGroup(handle) === null) {
        const paths = deps.findVmPaths(stoppedImpId);

        if (readGroupRecord(paths) !== null || finder.probeSharedSocket(null, paths)) {
          throw new Error('another VM holds the sleep paths');
        }

        return runner.commitMemory(paths, target);
      }

      const group = finder.requireGroup(handle);

      return runner.commitMemory(group.paths, target);
    },
    stop: async (handle, options) => {
      const group = finder.findGroup(handle);

      if (group === null) {
        return;
      }

      const failures: unknown[] = [];

      const collectFailure = (error: unknown): void => {
        failures.push(error);
      };

      const strays = listStrays(group);

      if (group.pid === null) {
        const pid = runner.readPid(group.paths);

        if (
          pid !== null &&
          !strays.includes(pid) &&
          runner.probeVmAlive(pid, group.paths, 'legacy')
        ) {
          throw new VmSurvivedError(pid, 'cannot verify VM ownership', handle.vmId);
        }
      }

      // every process gets its stop, so one survivor leaves no other process of the group running
      for (const stray of strays) {
        await runner.stopVm(stray, group.paths, false, true).catch(collectFailure);
      }

      // a recycled pid that a jail forged is alive, but it is not this imp's VM, and its stop
      // would kill another jail's process
      const identity = await finder.waitForProcessIdentity(group, deps.clock);

      if (identity === 'unknown') {
        throw new VmSurvivedError(group.pid ?? 0, 'cannot verify VM ownership', handle.vmId);
      }

      if (group.pid !== null && identity === 'owned') {
        try {
          const graceful = options.isGraceful && !finder.probeSharedSocket(group.pid, group.paths);

          const outcome = await runner.stopVm(group.pid, group.paths, graceful);

          const stopped = match(outcome ?? null)
            .with('gone', () => false)
            .with(null, () => true)
            .exhaustive();

          if (options.keepOutcome === true && !options.isGraceful && stopped) {
            const current = readGroupRecord(group.paths);

            if (
              current?.vmId === handle.vmId &&
              current.vmm?.pid === group.pid &&
              current.vmm.startTicks === group.startTicks
            ) {
              deps.groups.write(group.paths, { ...current, stopped: true });
            }
          }
        } catch (error) {
          collectFailure(error);
        }
      } else {
        await runner.releaseVm(group.paths).catch(collectFailure);
      }

      // a survivor outranks the other failures: the caller must not boot a second VM on its disk
      if (failures.length > 0) {
        throw failures.find((failure) => failure instanceof VmSurvivedError) ?? failures[0];
      }
    },
  };
}
