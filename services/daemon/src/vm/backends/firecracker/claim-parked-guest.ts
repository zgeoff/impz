import type { Clock } from '@zgeoff/std';
import type { StepTimings } from '../../../core/drivers/vm/types';
import { createMarks } from '../../../platform/process/create-marks';
import { sendClaim } from '../../agent-client/send-agent-request';
import type { ImpVmPaths } from '../../storage/vm-paths';
import type { Jails } from './create-jails';
import { createVsockDial } from './create-vsock-dial';
import type { CreateFirecrackerClient } from './firecracker-client';
import type { GroupRecord } from './group-record';
import { VM_DEVICES } from './setup-vm';
import type { ParkedClaim } from './types';

interface ParkedClaimDeps {
  readonly createClient: CreateFirecrackerClient;
  readonly clock: Pick<Clock, 'now'>;
  readonly jails: Pick<Jails, 'setupDiskOwner'>;
}

// Gives a parked boot template its disk, then its identity: the jail's user owns the disk before the
// drive moves to it, and the drive moves before the claim, because the parked agent touches the
// disk as soon as it has the claim.
export async function claimParkedGuest(
  deps: Readonly<ParkedClaimDeps>,
  group: Readonly<Pick<GroupRecord, 'jailUid'>>,
  paths: ImpVmPaths,
  request: Readonly<ParkedClaim>,
): Promise<StepTimings> {
  const timer = createMarks();

  if (group.jailUid !== null) {
    deps.jails.setupDiskOwner(paths, { uid: group.jailUid, gid: group.jailUid });
  }

  // virtio-blk tells the guest the disk's size through this config change, and the parked agent
  // waits for it before it touches the disk
  await deps.createClient(paths.apiSocket).patchDrive(VM_DEVICES.drives.rootfs, request.diskPath);

  timer.setMark('patch');

  await sendClaim(createVsockDial(paths), {
    ...request.claim,
    diskBytes: request.diskBytes,
    unixMs: deps.clock.now(),
  });

  timer.setMark('claim');

  return timer.marks;
}
