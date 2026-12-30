import { getErrorMessage } from '@impz/shared';
import type { SlotLease } from '../../platform/db/slot-lease';
import type { GroupIndex } from '../backends/firecracker/create-group-index';
import { buildFirecrackerHandle } from '../imps-contract/vm-handle';
import type { VmHandle } from '../imps-contract/vm-handle';
import { VmSurvivedError } from '../imps-contract/vm-survived-error';
import type { Group } from './create-group-finder';
import { findSurvivor } from './find-survivor';
import type { ReadLease } from './read-step-lease';
import type { VmSteps } from './vm-steps';
import type { WakeParams } from './wake-params';

interface GroupStopperDeps {
  readonly steps: Pick<VmSteps, 'stop'>;
  readonly groups: Pick<GroupIndex, 'remove'>;
  readonly findGroup: (handle: VmHandle) => Group | null;
  readonly readLease: ReadLease;
  readonly closeLease: (lease: SlotLease) => Promise<void>;
}

// what only the process that ran an operation knows, by operation
interface StopRecords {
  readonly survivors: Map<string, VmSurvivedError>;
  readonly failures: Map<string, Error>;
}

interface ClaimUndo {
  readonly operationId: string;
  readonly params: WakeParams;
}

export interface GroupStopper {
  // The disk stays open until the process is gone, so a stop that fails keeps the record.
  readonly stopGroup: (handle: VmHandle, operationId: string | null) => Promise<void>;

  // stops what is left of a VM that is about to launch again under the same ID
  readonly stopForRelaunch: (handle: VmHandle) => Promise<void>;

  // The launch ends by writing the stage of the group, after the page handler started. A group
  // without one was cut before that, and a load through it would find no handler.
  readonly stopUnfinishedLaunch: (handle: VmHandle) => Promise<boolean>;

  // Shuts the lease that a claim opened, and stops the VM when it cannot: a guest never runs on an
  // open ruleset that the undo could not close.
  readonly undoClaim: (ctx: ClaimUndo) => Promise<void>;
}

export function createGroupStopper(
  deps: Readonly<GroupStopperDeps>,
  records: Readonly<StopRecords>,
): GroupStopper {
  const runStop = async (
    handle: VmHandle,
    operationId: string | null,
    options: Parameters<VmSteps['stop']>[1],
  ): Promise<void> => {
    const group = deps.findGroup(handle);

    if (group === null) {
      return;
    }

    try {
      await deps.steps.stop(handle, options);
    } catch (error) {
      // a stop that fails for any reason never proved the group gone, so the group may hold the disk
      if (operationId !== null) {
        const survivor = findSurvivor(error);

        records.survivors.set(
          operationId,
          new VmSurvivedError(
            survivor?.pid ?? group.pid ?? 0,
            survivor?.message ?? getErrorMessage(error),
            handle.vmId,
          ),
        );
      }

      throw error;
    }

    deps.groups.remove(group.paths, group.record);
  };

  const stopGroup: GroupStopper['stopGroup'] = (handle, operationId) =>
    runStop(handle, operationId, { isGraceful: false });

  const stopForRelaunch: GroupStopper['stopForRelaunch'] = (handle) =>
    runStop(handle, null, { isGraceful: false, isRelaunching: true });

  const stopUnfinishedLaunch: GroupStopper['stopUnfinishedLaunch'] = async (handle) => {
    const group = deps.findGroup(handle);

    if (group === null || group.record.stage !== undefined) {
      return false;
    }

    await stopForRelaunch(handle);

    return true;
  };

  const undoClaim: GroupStopper['undoClaim'] = async (ctx) => {
    const params = ctx.params;
    const by = params.leaseId === null ? { slot: params.slot } : { leaseId: params.leaseId };

    const stopAndRethrow = async (error: unknown): Promise<never> => {
      // a stop that fails too keeps the failure that made it necessary, beside its own
      try {
        await stopGroup(buildFirecrackerHandle(params.vmId), ctx.operationId);
      } catch (stopError) {
        throw new AggregateError(
          [error, stopError],
          `${getErrorMessage(error)}; the VM did not stop: ${getErrorMessage(stopError)}`,
          { cause: stopError },
        );
      }

      // the VM is stopped, so the open operation holds no survivor, and its caller reads this
      const failure = error instanceof Error ? error : new Error(String(error));

      records.failures.set(ctx.operationId, failure);
      throw error;
    };

    const lease = await deps.readLease(by).catch(stopAndRethrow);

    if (lease?.impId === params.impId) {
      await deps.closeLease(lease).catch(stopAndRethrow);
    }
  };

  return { stopGroup, stopForRelaunch, stopUnfinishedLaunch, undoClaim };
}
