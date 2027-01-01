import { getErrorMessage } from '@impz/shared';
import type { VMRecords } from '../../core/drivers/vm/types';
import { buildFirecrackerHandle } from '../../core/drivers/vm/vm-handle';
import { VmSurvivedError } from '../../core/drivers/vm/vm-survived-error';
import type { GroupIndex } from '../backends/firecracker/create-group-index';
import type { createGroupFinder } from './create-group-finder';
import { findSurvivor } from './find-survivor';
import type { VmSteps } from './vm-steps';

interface VMRecordsDeps {
  readonly steps: Pick<VmSteps, 'stop'>;
  readonly groups: Pick<GroupIndex, 'remove'>;
  readonly finder: Pick<ReturnType<typeof createGroupFinder>, 'findGroup'>;
}

export function createVMRecords(deps: Readonly<VMRecordsDeps>): VMRecords {
  return {
    read: (vmID) => {
      const group = deps.finder.findGroup(buildFirecrackerHandle(vmID));

      return group === null
        ? null
        : {
            impID: group.record.impId,
            pid: group.pid,
            launchedAtMs: group.record.launchedAtMs ?? null,
            hasLaunched: group.record.stage !== undefined,
            isStopped: group.record.stopped === true,
          };
    },
    stop: async (vmID) => {
      const handle = buildFirecrackerHandle(vmID);
      const group = deps.finder.findGroup(handle);

      try {
        await deps.steps.stop(handle, { isGraceful: false, keepOutcome: true });
      } catch (error) {
        const survivor = findSurvivor(error);

        throw new VmSurvivedError(
          survivor?.pid ?? group?.pid ?? 0,
          survivor?.message ?? getErrorMessage(error),
          vmID,
        );
      }
    },
    remove: (vmID) => {
      const group = deps.finder.findGroup(buildFirecrackerHandle(vmID));

      if (group !== null) {
        deps.groups.remove(group.paths, group.record);
      }
    },
  };
}
