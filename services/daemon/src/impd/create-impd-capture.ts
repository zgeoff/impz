import { dirname } from 'node:path';
import type { Checkpoint, PrincipalId } from '@impz/api';
import type { JsonValue, OperationDefinition, OperationRunner } from '@impz/durable';
import { createCaptureOperation } from '../core/capture/create-capture-operation';
import {
  createCaptureSource,
  createSyncedDiskCapture,
} from '../core/capture/create-synced-disk-capture';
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

type CaptureCheckpoint = (
  imp: HeldRecord,
  label: string | undefined,
  caller?: PrincipalId,
) => Promise<Checkpoint>;

interface CheckpointGuests {
  readonly dialImp: (imp: HeldRecord) => AgentDial;
  readonly requireRunningImp: (imp: HeldRecord) => Promise<HeldRecord>;
}

export interface CheckpointCaptureHooks {
  readonly createCheckpointCapture: (
    deps: Readonly<{
      db: ImpdDeps['db'];
      now: () => number;
      capture: ReturnType<typeof createSyncedDiskCapture>;
    }>,
  ) => CaptureCheckpoint;
  readonly appendCapturedCheckpoint: CaptureDeps['onPublished'];
  readonly withLegacyCheckpointRecovery: <Params extends JsonValue>(
    db: ImpdDeps['db'],
    definition: OperationDefinition<Params, ImpTransaction>,
  ) => {
    readonly definition: OperationDefinition<Params, ImpTransaction>;
    readonly recover: (run: () => Promise<void>) => Promise<void>;
    readonly recoverEnded: () => Promise<void>;
  };
}

export function createImpdCapture(
  deps: Pick<ImpdDeps, 'db' | 'storage' | 'clock' | 'freezer'>,
  core: CaptureCore,
  gate: CaptureDeps['gate'],
  hooks: CheckpointCaptureHooks,
) {
  const storage = deps.storage;

  return <Params extends JsonValue>(
    artifactCreate: OperationDefinition<Params, ImpTransaction>,
    findRunner: () => OperationRunner<ImpTransaction>,
  ) => {
    const legacy = hooks.withLegacyCheckpointRecovery(deps.db, artifactCreate);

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
      gate,
      findRunner,
      onPublished: hooks.appendCapturedCheckpoint,
      isRoomFailure,
    });

    const definitions = [legacy.definition, capture.definition];

    const forImps = (imps: CheckpointGuests, budget: Pick<DiskBudget, 'requireRoom'>) => {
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

      const captureDisk = createSyncedDiskCapture(options);
      const withSource = createCaptureSource(options);

      return {
        captureDisk,
        captureCheckpoint: hooks.createCheckpointCapture({
          db: deps.db,
          now: deps.clock.now,
          capture: captureDisk,
        }),
        withForkDisk: async (imp: HeldRecord, copy: () => Promise<void>) => {
          await withSource(imp, false, copy);
        },
      };
    };

    return {
      legacy: legacy.definition,
      definitions,
      recover: () => legacy.recover(findRunner().recover),
      recoverEnded: legacy.recoverEnded,
      abandoned: capture.abandoned,
      canUndoStage: capture.canUndoStage,
      forImps,
    };
  };
}
