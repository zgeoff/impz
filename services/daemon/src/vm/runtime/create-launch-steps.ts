import type { Clock } from '@zgeoff/std';
import type { GroupIndex } from '../backends/firecracker/create-group-index';
import { buildFirecrackerHandle } from '../imps-contract/vm-handle';
import type { VmHandle } from '../imps-contract/vm-handle';
import type { Group } from './create-group-finder';
import type { WakeDependencies } from './types';
import type { VmSteps } from './vm-steps';

type LaunchHooks = Pick<
  WakeDependencies,
  'recordVmLaunch' | 'writeVmEnd' | 'probeVmHeld' | 'probeBootTemplate'
>;

interface LaunchDependencies {
  readonly kind: 'boot' | 'wake';
  readonly clock: Pick<Clock, 'now'>;
  readonly steps: VmSteps;
  readonly findGroup: (handle: VmHandle) => Group | null;
  readonly groups: GroupIndex;
  readonly wake: LaunchHooks;
}

interface LiveLaunch {
  vmID: string | null;
  held: boolean;
  template: boolean;
  startedAtMs: number;
}

export function createLaunchSteps(deps: Readonly<LaunchDependencies>) {
  const steps = deps.steps;

  const live = new Map<string, LiveLaunch>();
  const missing = new Set<string>();

  const writeEnd = async (impID: string, vmID: string, stopped: boolean): Promise<void> => {
    const current = live.get(impID);
    const caller = current?.vmID === vmID ? current : undefined;

    const template =
      caller === undefined && deps.kind === 'wake'
        ? await deps.wake.probeBootTemplate(impID, vmID)
        : caller?.template === true;

    const startedAtMs = deps.groups.read(vmID)?.launchedAtMs ?? caller?.startedAtMs;

    const held = await deps.wake.writeVmEnd({
      impID,
      vmID,
      kind: template ? 'boot' : deps.kind,
      how: stopped ? 'stopped' : 'lost',
      recovered: caller === undefined,
      ...(startedAtMs !== undefined && { startedAtMs }),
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
      );
    }
  };

  const wrapped: VmSteps = {
    ...steps,
    stop,
    inspect: async (handle) => {
      const phase = await steps.inspect(handle);

      if (phase === 'gone' && deps.findGroup(handle) === null) {
        missing.add(handle.vmId);
      }

      return phase;
    },
    launch: async (plan) => {
      const caller = live.get(plan.impId);

      if (caller?.vmID === null) {
        caller.vmID = plan.vmId;
        caller.template = plan.purpose === 'restore';
      } else {
        const handle = buildFirecrackerHandle(plan.vmId);
        const group = deps.findGroup(handle);

        if (group !== null) {
          await stop(handle, { isGraceful: false });

          deps.groups.remove(group.paths, group.record);
        } else if (missing.delete(plan.vmId)) {
          await writeEnd(plan.impId, plan.vmId, false);
        }

        const held = await deps.wake.probeVmHeld(plan.impId);

        if (caller?.held === true || held) {
          throw new Error('the host must reboot before this VM can launch again');
        }
      }

      deps.wake.recordVmLaunch(plan.impId, plan.vmId);

      const launchedAtMs = deps.clock.now();

      if (caller !== undefined) {
        caller.startedAtMs = launchedAtMs;
      }

      const result = await steps.launch(plan);

      const launched = deps.findGroup(buildFirecrackerHandle(plan.vmId));

      if (launched && launched.record.launchedAtMs === undefined) {
        deps.groups.write(launched.paths, { ...launched.record, launchedAtMs });
      }

      return result;
    },
  };

  return {
    steps: wrapped,
    markLive: (impID: string) => {
      live.set(impID, { vmID: null, held: false, template: false, startedAtMs: deps.clock.now() });
    },
    forgetLive: (impID: string) => {
      live.delete(impID);
    },
  };
}
