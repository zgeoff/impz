import { dirname } from 'node:path';
import type { JsonValue, OperationDefinition, OperationRunner } from '@impz/durable';
import { createCaptureOperation } from '../core/capture/create-capture-operation';
import type { ImpTransaction } from '../platform/db/with-imp-transaction';
import { writeToDiskAsync } from '../platform/process/write-to-disk-async';
import { isRoomFailure } from '../vm/storage/is-room-failure';
import type { ImpdDeps } from './impd-deps';

type CaptureDeps = Parameters<typeof createCaptureOperation>[0];

export type CaptureCore = Pick<CaptureDeps, 'files' | 'transactions'>;

export interface CheckpointCaptureHooks {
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
  deps: Pick<ImpdDeps, 'db' | 'storage'>,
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
      kind: 'checkpoint',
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

    return {
      legacy: legacy.definition,
      definitions,
      recover: () => legacy.recover(findRunner().recover),
      recoverEnded: legacy.recoverEnded,
      abandoned: capture.abandoned,
      canUndoStage: capture.canUndoStage,
    };
  };
}
