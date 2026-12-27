import { toTagged } from '@zgeoff/std';
import type { WorkID } from '../../core/drivers/disk/types';
import type { FilesID, ImpID } from '../../core/tables/types';
import type { LiveStorage } from '../../vm/storage/storage-backend';
import { toReplayDiskId } from '../../vm/storage/to-replay-disk-id';

export const DISK_ID = toTagged<ImpID>('reed');
export const FILES_ID = toTagged<FilesID>('saved-reed');
export const CAPTURE_ID = toTagged<FilesID>('captured-reed');
export const WORK_ID = toTagged<WorkID>('d0ed79bc-ee4d-4944-aa41-3428db7ac593');
export const REPLAY_ID = toReplayDiskId('pond');
export const CHECKPOINT_ID = 'cp-birch';
export const IMAGE = 'sha256:abc123';
export const TEMPLATE = 'willow';

export const LIVE: LiveStorage = {
  impIds: new Set([DISK_ID, REPLAY_ID]),
  artifactKeys: new Set([FILES_ID, CAPTURE_ID]),
  checkpointIds: new Set([CHECKPOINT_ID]),
  imageDigests: new Set([IMAGE]),
  templateKeys: new Set([TEMPLATE]),
  openOperationIds: new Set([WORK_ID]),
};
