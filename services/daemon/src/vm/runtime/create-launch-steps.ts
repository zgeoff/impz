import type { Clock } from '@zgeoff/std';
import type { GroupIndex } from '../backends/firecracker/create-group-index';
import { buildFirecrackerHandle } from '../imps-contract/vm-handle';
import type { VmHandle } from '../imps-contract/vm-handle';
import type { Group } from './create-group-finder';
import type { WakeDependencies } from './types';
import type { GrantedSteps, VmSteps } from './vm-steps';

type LaunchHooks = Pick<
  WakeDependencies,
  'hasGrant' | 'recordVmLaunch' | 'writeVmEnd' | 'probeVmHeld' | 'probeBootTemplate'
>;

interface LaunchDependencies {
  readonly kind: 'boot' | 'wake';
  readonly clock: Pick<Clock, 'now'>;
  readonly steps: VmSteps;
  readonly findGroup: (handle: VmHandle) => Group | null;
  readonly groups: GroupIndex;
  readonly probeVmGone: (impID: string, vmID: string) => boolean;
  readonly wake: LaunchHooks;
}

// what a caller that waits for its start in this process needs to know of the VM's end, which it
// commits itself; nobody waits for a start that goes on after a restart
interface WaitingCaller {
  readonly replacedVM: string | undefined;
  held: boolean;
  template: boolean;
  startedAtMs: number | undefined;
}

export function createLaunchSteps(deps: Readonly<LaunchDependencies>) {
  const steps = deps.steps;

  const callers = new Map<string, WaitingCaller>();
  const missing = new Set<string>();

  const writeEnd = async (
    impID: string,
    vmID: string,
    stopped: boolean,
    isRelaunching = false,
  ): Promise<void> => {
    const current = callers.get(vmID);
    const caller = current?.startedAtMs === undefined ? undefined : current;

    const template =
      caller === undefined && deps.kind === 'wake'
        ? await deps.wake.probeBootTemplate(impID, vmID)
        : caller?.template === true;

    const startedAtMs = deps.groups.read(vmID)?.launchedAtMs ?? caller?.startedAtMs;
    const replacedVM = caller?.replacedVM;

    const held = await deps.wake.writeVmEnd({
      impID,
      vmID,
      kind: template ? 'boot' : deps.kind,
      how: stopped ? 'stopped' : 'lost',
      recovered: caller === undefined,
      ...(startedAtMs !== undefined && { startedAtMs }),
      ...(replacedVM !== undefined && { replacedVM }),
      ...(isRelaunching && { isRelaunching: true }),
    });

    if (caller !== undefined) {
      caller.held = held;
    }
  };

  const stop: VmSteps['stop'] = async (handle, options) => {
    const group = deps.findGroup(handle);

    await steps.stop(handle, { ...options, keepOutcome: true });

    if (group !== null) {
      await writeEnd(
        group.record.impId,
        handle.vmId,
        deps.groups.read(handle.vmId)?.stopped === true,
        options.isRelaunching,
      );
    }
  };

  const wrapped: GrantedSteps = {
    ...steps,
    stop,
    inspect: async (handle) => {
      const phase = await steps.inspect(handle);

      if (phase === 'gone' && deps.findGroup(handle) === null) {
        missing.add(handle.vmId);
      }

      return phase;
    },
    launch: async (plan, admit) => {
      const caller = callers.get(plan.vmId);
      const handle = buildFirecrackerHandle(plan.vmId);

      if (caller !== undefined && caller.startedAtMs === undefined) {
        caller.template = plan.purpose === 'restore';
      } else {
        const group = deps.findGroup(handle);

        if (group !== null) {
          await stop(handle, { isGraceful: false, isRelaunching: true });

          deps.groups.remove(group.paths, group.record);
        } else if (missing.has(plan.vmId)) {
          if (!deps.probeVmGone(plan.impId, plan.vmId)) {
            throw new Error(`Cannot confirm exit for VM ${plan.vmId}`);
          }

          await writeEnd(plan.impId, plan.vmId, false, true);

          missing.delete(plan.vmId);
        }

        const held = await deps.wake.probeVmHeld(plan.impId);

        if (caller?.held === true || held) {
          throw new Error('the host must reboot before this VM can launch again');
        }
      }

      const isAsking = !deps.wake.hasGrant(plan.vmId);

      if (isAsking) {
        if (!deps.probeVmGone(plan.impId, plan.vmId)) {
          throw new Error(`Cannot confirm exit for VM ${plan.vmId}`);
        }

        await admit();
      }

      const launchedAtMs = deps.clock.now();

      try {
        deps.wake.recordVmLaunch(plan.impId, plan.vmId);

        if (caller !== undefined) {
          caller.startedAtMs = launchedAtMs;
        }

        const result = await steps.launch(plan);

        const launched = deps.findGroup(handle);

        if (launched && launched.record.launchedAtMs === undefined) {
          deps.groups.write(launched.paths, { ...launched.record, launchedAtMs });
        }

        return result;
      } catch (error) {
        if (
          isAsking &&
          deps.findGroup(handle) === null &&
          deps.probeVmGone(plan.impId, plan.vmId)
        ) {
          await writeEnd(plan.impId, plan.vmId, true);
        }

        throw error;
      }
    },
  };

  return {
    steps: wrapped,
    runForCaller: async <T>(
      vmID: string,
      replacedVM: string | undefined,
      run: () => Promise<T>,
    ): Promise<T> => {
      callers.set(vmID, { replacedVM, held: false, template: false, startedAtMs: undefined });

      try {
        return await run();
      } finally {
        callers.delete(vmID);
      }
    },
  };
}
