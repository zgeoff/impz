import { getErrorMessage } from '@impz/shared';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { GroupIndex } from '../backends/firecracker/create-group-index';
import type { GroupRecord } from '../backends/firecracker/group-record';
import type { VmRunner } from '../backends/firecracker/vm-runner';
import type { ImpVmPaths } from '../storage/vm-paths';

// A wake builds the jail again, and a failed removal must not fail a sleep that landed. The record
// stays after a failed removal, so the next startup finds the group and removes the jail again.
export async function removeDeadGroup(
  deps: Readonly<{ runner: Pick<VmRunner, 'removeJail'>; groups: GroupIndex }>,
  record: Readonly<GroupRecord>,
  paths: ImpVmPaths,
): Promise<void> {
  try {
    await deps.runner.removeJail(paths);
  } catch (error) {
    getImpdLogger('jail').warning('jail {impId}: {error}', {
      impId: record.impId,
      error: getErrorMessage(error),
    });

    return;
  }

  deps.groups.remove(paths, record);
}
