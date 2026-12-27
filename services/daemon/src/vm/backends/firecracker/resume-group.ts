import type { ImpVmPaths } from '../../storage/vm-paths';
import type { Jails } from './create-jails';
import type { CreateFirecrackerClient } from './firecracker-client';
import type { GroupRecord } from './group-record';
import { requireVmmPid } from './group-record';
import { pickResumeAction } from './pick-resume-action';
import { VM_DEVICES } from './setup-vm';
import type { ResumeOptions } from './types';

interface ResumeDeps {
  readonly jails: Jails;
  readonly createClient: CreateFirecrackerClient;
  readonly write: (paths: ImpVmPaths, record: GroupRecord) => void;
}

export async function resumeGroup(
  deps: Readonly<ResumeDeps>,
  record: Readonly<GroupRecord>,
  paths: ImpVmPaths,
  resumeOptions?: ResumeOptions,
) {
  const api = deps.createClient(paths.apiSocket);

  const state =
    record.stage === undefined || record.stage === 'launched' || record.resuming === true
      ? await api.readInstanceState()
      : null;

  if (record.resuming === true && state === 'Running') {
    return;
  }

  const action = pickResumeAction(record.stage, state);

  if (action.call === null) {
    return;
  }

  if (action.isSealNeeded) {
    deps.jails.removeUffdDevice(paths.impId);
    deps.jails.seal(paths, requireVmmPid(record));
  }

  // before the guest runs, and again on a rerun that a cut left, which patches the same path
  if (resumeOptions?.diskPath !== undefined) {
    await api.patchDrive(VM_DEVICES.drives.rootfs, resumeOptions.diskPath);
  }

  deps.write(paths, { ...record, resuming: true });

  await (action.call === 'start' ? api.instanceStart() : api.resume());
}
