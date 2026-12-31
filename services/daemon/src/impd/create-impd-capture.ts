import { dirname } from 'node:path';
import type { JsonValue, OperationDefinition, OperationRunner } from '@impz/durable';
import { createCaptureOperation } from '../core/capture/create-capture-operation';
import type { MemoryCapture } from '../core/capture/create-memory-capture';
import { createPausedCapture } from '../core/capture/create-paused-capture';
import { createSyncedDiskCapture } from '../core/capture/create-synced-disk-capture';
import type { HeldRecord } from '../core/turns/types';
import type { ImpTransaction } from '../platform/db/with-imp-transaction';
import { writeToDiskAsync } from '../platform/process/write-to-disk-async';
import { sendFreeze, sendThawProof } from '../vm/agent-client/send-agent-request';
import type { AgentDial } from '../vm/imps-contract/agent-dial';
import type { DiskBudget } from '../vm/storage/disk-budget';
import { isRoomFailure } from '../vm/storage/is-room-failure';
import type { ImpdDeps } from './impd-deps';

type CaptureDeps = Parameters<typeof createCaptureOperation>[0];

export type CaptureCore = Pick<CaptureDeps, 'files' | 'transactions'>;

type PausedCaptureDeps = Parameters<typeof createPausedCapture>[0];

interface CheckpointGuests {
  readonly dialImp: (imp: HeldRecord) => AgentDial;
  readonly requireRunningImp: (imp: HeldRecord) => Promise<HeldRecord>;
  readonly pausedGuests: Pick<PausedCaptureDeps, 'readPlan' | 'runHeld'>;
}

type CaptureMemory = Pick<MemoryCapture, 'write'> & ReturnType<CaptureDeps['findMemory']>;

export type CheckpointPublished = CaptureDeps['onPublished'];

export function createImpdCapture(
  deps: Pick<ImpdDeps, 'db' | 'storage' | 'clock' | 'freezer'>,
  core: CaptureCore,
  onPublished: CheckpointPublished,
) {
  const storage = deps.storage;

  return <Params extends JsonValue>(
    artifactCreate: OperationDefinition<Params, ImpTransaction>,
    findRunner: () => OperationRunner<ImpTransaction>,
    findMemory: () => CaptureMemory,
  ) => {
    const capture = createCaptureOperation({
      db: deps.db,
      transactions: core.transactions,
      files: core.files,
      storage: {
        copy: storage.captureArtifactDisk,
        flush: async (key) => {
          const disk = await storage.openPart(key, 'disk');

          await writeToDiskAsync([disk, dirname(disk)]);
        },
        rename: storage.renameArtifact,
        remove: storage.removeArtifact,
      },
      findRunner,
      findMemory,
      onPublished,
      isRoomFailure,
    });

    const definitions = [artifactCreate, capture.definition];

    const forImps = (
      imps: CheckpointGuests,
      budget: Pick<DiskBudget, 'requireRoom' | 'withRoom'>,
    ) => {
      const freezer = deps.freezer;

      const options: Parameters<typeof createSyncedDiskCapture>[0] = {
        capture: capture.capture,
        monotonicNow: () => performance.now(),
        requireRoom: () => budget.requireRoom(0),
        requireRunning: imps.requireRunningImp,
        freezer: (imp) => {
          const dial = imps.dialImp(imp);

          return {
            freeze: () => (freezer?.freeze ?? sendFreeze)(dial, 10_000),
            thaw: async () => {
              if (freezer === undefined) {
                return sendThawProof(dial);
              }

              await freezer.thaw(dial);

              return 'unknown';
            },
          };
        },
      };

      return {
        captureDisk: createSyncedDiskCapture(options),
        capturePaused: createPausedCapture({
          ...imps.pausedGuests,
          capture: capture.capture,
          withRoom: budget.withRoom,
          writeMemory: (work) => findMemory().write(work),
        }),
      };
    };

    return {
      definitions,
      abandoned: capture.abandoned,
      canUndoStage: capture.canUndoStage,
      forImps,
    };
  };
}
