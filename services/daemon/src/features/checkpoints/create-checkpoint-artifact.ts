import type { PrincipalId } from '@impz/api';
import { readOpenOperations } from '@impz/durable';
import type { JsonValue, OperationDefinition } from '@impz/durable';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { toApiCheckpoint } from '../../api/to-api-checkpoint';
import type { createSyncedDiskCapture } from '../../core/capture/create-synced-disk-capture';
import type { HeldRecord } from '../../core/turns/types';
import { formatOperationPrincipal } from '../../platform/db/format-operation-principal';
import { publishAfterCommit } from '../../platform/db/observe-imp-writes';
import type { ImpDatabase } from '../../platform/db/open-database';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { buildConflictError } from '../../platform/errors/build-not-found-error';
import { ImpdError, isImpdError } from '../../platform/errors/impd-error';
import { OPERATION_HOLDER_PREFIX } from '../../vm/storage/artifacts/constants';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import { appendCheckpointEvent, readCheckpointById } from './checkpoint-record';
import type { CheckpointRecord } from './checkpoint-record';

interface CheckpointArtifactDeps {
  readonly db: ImpDatabase;
  readonly artifacts: Pick<ArtifactService, 'createArtifact'>;
}

interface CheckpointArtifactInput {
  readonly impId: string;
  readonly label: string | null;
  readonly diskBytes: number;
  readonly identity: CheckpointRecord['identity'];

  // the time the checkpoint had where it came from
  readonly createdAt?: Date;

  // the disk the checkpoint captures, when it is not the imp's own
  readonly diskImpId?: string;
}

// The caller holds the imp's freeze, so the capture is of a consistent disk. The imp holds the new
// checkpoint until the imp is destroyed, and its label is a tag in the imp's scope.
export async function createCheckpointArtifact(
  deps: CheckpointArtifactDeps,
  input: Readonly<CheckpointArtifactInput>,
): Promise<CheckpointRecord> {
  const created = await deps.artifacts.createArtifact({
    kind: 'checkpoint',
    origin: { impId: input.impId },
    source: { kind: 'imp-disk', impId: input.diskImpId ?? input.impId },
    meta: {
      diskBytes: input.diskBytes,
      ...(input.identity !== undefined && { identity: input.identity }),
    },
    ...(input.createdAt !== undefined && { createdAtMs: input.createdAt.getTime() }),
    ...(input.label !== null && { tag: { scope: { imp: input.impId }, name: input.label } }),
    holder: `imp:${input.impId}`,
  });

  if (created.kind === 'refused') {
    if (created.refusal.code === 'ARTIFACT_TAG_TAKEN') {
      throw buildConflictError('checkpoint', input.label ?? '');
    }

    if (created.refusal.code === 'ARTIFACT_TAG_RESERVED') {
      throw new ImpdError('BAD_REQUEST', { message: `a label must not be ${input.label ?? ''}` });
    }

    throw new Error(`the checkpoint was refused: ${created.refusal.code}`);
  }

  const record = await readCheckpointById(deps.db, created.artifact.id);

  if (record === undefined) {
    throw new Error(`checkpoint ${created.artifact.id} was written and is gone`);
  }

  await withImpTransaction(deps.db, (trx, at) =>
    appendCheckpointEvent(trx, at, 'CheckpointAdded', record),
  );

  return record;
}

export const captureHooks = {
  createCheckpointCapture,
  appendCapturedCheckpoint,
  withLegacyCheckpointRecovery,
};

function createCheckpointCapture(
  deps: Readonly<{
    db: ImpDatabase;
    now: () => number;
    capture: ReturnType<typeof createSyncedDiskCapture>;
  }>,
) {
  return async (imp: HeldRecord, label: string | undefined, caller?: PrincipalId) => {
    const id = `cp-${Bun.randomUUIDv7('hex', deps.now())}`;
    const holder = `imp:${imp.id}`;

    const holds =
      label === undefined
        ? [{ holder, label: null }]
        : [
            { holder, label: null },
            { holder, label },
          ];

    try {
      const principal = caller === undefined ? 'impd' : formatOperationPrincipal(caller);

      await deps.capture(imp, { id, kind: 'checkpoint', holds, principal });
    } catch (error) {
      if (isImpdError(error, 'LABEL_TAKEN')) {
        throw buildConflictError('checkpoint', label ?? '');
      }

      throw error;
    }

    const checkpoint = await readCheckpointById(deps.db, id);

    invariant(checkpoint, `Capture ${id} succeeded without a checkpoint.`);

    return toApiCheckpoint(checkpoint);
  };
}

async function appendCapturedCheckpoint(trx: ImpTransaction, atMs: number, id: string) {
  const checkpoint = await readCheckpointById(trx, id);

  invariant(checkpoint, `Capture ${id} has no checkpoint to announce.`);

  await appendCheckpointEvent(trx, atMs, 'CheckpointAdded', checkpoint);
}

function withLegacyCheckpointRecovery<Params extends JsonValue>(
  db: ImpDatabase,
  legacy: OperationDefinition<Params, ImpTransaction>,
) {
  const recovering = new Map<string, string>();

  const state = { isRecovering: false };

  invariant(legacy.kind === 'artifact-create', 'Expected the shipped artifact-create definition.');

  const definition: OperationDefinition<Params, ImpTransaction> = {
    ...legacy,
    steps: legacy.steps.map((step) => {
      if (step.name !== 'release') {
        return step;
      }

      return {
        ...step,
        run: async (ctx) => {
          const result = await step.run(ctx);

          const id = recovering.get(ctx.operationId);

          if (id === undefined) {
            return result;
          }

          invariant(result?.kind === undefined, 'The legacy release is a plain step.');

          return {
            ...result,
            write: async (trx: ImpTransaction) => {
              await result?.write?.(trx);

              await appendLegacyCheckpoint(trx, db.log.now(), ctx.operationId, id);

              publishAfterCommit(trx, () => {
                recovering.delete(ctx.operationId);
              });
            },
          };
        },
      };
    }),
  };

  const recover = async (run: () => Promise<void>): Promise<void> => {
    invariant(!state.isRecovering, 'Legacy checkpoints are already recovering.');

    state.isRecovering = true;

    try {
      const open = await readOpenOperations(db, { kind: legacy.kind });

      recovering.clear();

      for (const operation of open) {
        const id = readLegacyCheckpointID(operation.params);

        if (id === null || operation.ending !== null || operation.cancelRequested) {
          continue;
        }

        recovering.set(operation.id, id);

        if (operation.steps.some((step) => step.name === 'release' && step.state === 'succeeded')) {
          await withImpTransaction(db, (trx, atMs) =>
            appendLegacyCheckpoint(trx, atMs, operation.id, id),
          );
        }
      }

      await run();

      const remaining = await readOpenOperations(db, { kind: legacy.kind });

      const ids = new Set(remaining.map((operation) => operation.id));

      for (const id of recovering.keys()) {
        if (!ids.has(id)) {
          recovering.delete(id);
        }
      }
    } finally {
      state.isRecovering = false;
    }
  };

  return { definition, recover, recoverEnded: () => recoverEndedCheckpoints(db, legacy.kind) };
}

const CHECKPOINT_ANNOUNCED = '$.checkpointAddedRecovered';

async function appendLegacyCheckpoint(
  trx: ImpTransaction,
  atMs: number,
  operationID: string,
  id: string,
): Promise<void> {
  const checkpoint = await readCheckpointById(trx, id);

  if (checkpoint === undefined) {
    return;
  }

  const marked = await trx
    .updateTable('operations')
    .set((eb) => ({
      result: eb.fn<string>('json_set', [
        eb.fn('coalesce', ['result', eb.val('{}')]),
        eb.val(CHECKPOINT_ANNOUNCED),
        eb.val(1),
      ]),
    }))
    .where('id', '=', operationID)
    .where((eb) => eb(eb.fn('json_extract', ['result', eb.val(CHECKPOINT_ANNOUNCED)]), 'is', null))
    .returning('id')
    .executeTakeFirst();

  if (marked === undefined) {
    return;
  }

  const event = await trx
    .selectFrom('events')
    .select('seq')
    .where('kind', '=', 'CheckpointAdded')
    .where('target_id', '=', checkpoint.impId)
    .where((eb) =>
      eb(eb.fn<string>('json_extract', ['payload', eb.val('$.checkpoint.id')]), '=', id),
    )
    .executeTakeFirst();

  if (event === undefined) {
    await appendCheckpointEvent(trx, atMs, 'CheckpointAdded', checkpoint);
  }
}

async function recoverEndedCheckpoints(db: ImpDatabase, kind: string): Promise<void> {
  await withImpTransaction(db, async (trx, atMs) => {
    const ended = await trx
      .selectFrom('operations')
      .innerJoin('artifacts', 'artifacts.id', 'operations.target_id')
      .select(['operations.id', 'operations.params'])
      .where('operations.kind', '=', kind)
      .where('operations.state', '=', 'succeeded')
      .where('artifacts.kind', '=', 'checkpoint')
      .where('artifacts.state', '=', 'ready')
      .where((eb) =>
        eb(eb.fn('json_extract', ['operations.result', eb.val(CHECKPOINT_ANNOUNCED)]), 'is', null),
      )

      // A surviving hold proves the old caller never appended the addition. Once it drops the
      // hold, pruning can leave the same rows for an omitted or pruned addition, even when the
      // terminal survives a watermark advanced by an unrelated event.
      .where((eb) => {
        const prunedThrough = eb
          .selectFrom('event_log')
          .select('pruned_through')
          .where('id', '=', 1);

        const retainedTerminals = eb
          .selectFrom('events')
          .select('operation_id')
          .where('kind', '=', 'operation.ended')
          .where('seq', '>', prunedThrough);

        const holder = eb.fn<string>('concat', [eb.val(OPERATION_HOLDER_PREFIX), 'operations.id']);

        const unfinishedCall = eb
          .selectFrom('file_holds')
          .select('holder')
          .whereRef('artifact_id', '=', 'operations.target_id')
          .where('label', 'is', null)
          .where('holder', '=', holder);

        return eb.or([eb.exists(unfinishedCall), eb('operations.id', 'in', retainedTerminals)]);
      })
      .execute();

    for (const operation of ended) {
      const params: unknown = JSON.parse(operation.params);
      const id = readLegacyCheckpointID(params);

      if (id !== null) {
        await appendLegacyCheckpoint(trx, atMs, operation.id, id);
      }
    }
  });
}

const LegacyCheckpoint = z.object({
  kind: z.literal('checkpoint'),
  artifactId: z.string(),
  origin: z.object({ impId: z.string() }),
  source: z.object({ kind: z.literal('imp-disk'), impId: z.string() }),
  holder: z.string(),
  createdAtMs: z.null(),
});

function readLegacyCheckpointID(value: unknown): string | null {
  const result = LegacyCheckpoint.safeParse(value);

  if (!result.success) {
    return null;
  }

  const params = result.data;

  return params.origin.impId === params.source.impId &&
    params.holder === `imp:${params.origin.impId}`
    ? params.artifactId
    : null;
}
