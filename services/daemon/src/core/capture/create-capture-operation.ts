import { OperationStepError, defineOperation, readOperation } from '@impz/durable';
import type { FinalStepOutput, Operation, OperationRunner } from '@impz/durable';
import { toSettledResult, toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { buildArrivalKeys } from '../../platform/build-arrival-keys';
import { isSQLiteFull } from '../../platform/db/is-sqlite-full';
import type { ImpDatabase } from '../../platform/db/open-database';
import { CAPTURE_KIND } from '../../platform/db/read-open-captures';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import { ImpdError, isImpdError } from '../../platform/errors/impd-error';
import type { FileStorage, Files, Holder, SavedFiles } from '../files/types';
import type { Transactions, Trx } from '../tables/create-transactions';
import { buildRefused, isRefused } from '../tables/refused';
import type { FilesID } from '../tables/types';

export { CAPTURE_KIND } from '../../platform/db/read-open-captures';
const CaptureHold = z.object({ holder: z.string(), label: z.string().nullable() });
const CaptureHolds = z.array(CaptureHold).min(1).readonly();

const Params = z.object({
  id: z.string(),
  impID: z.string(),
  holds: CaptureHolds,
  diskBytes: z.int().nonnegative(),
});

const CapturedDisk = z.object({ sizeBytes: z.int().nonnegative(), wasPending: z.boolean() });
const DiskFullCommit = z.object({ code: z.literal('DISK_FULL'), why: z.string() });

type CaptureParams = z.infer<typeof Params> & { readonly kind: SavedFiles['kind'] };

export type CaptureDiskRequest = Pick<CaptureParams, 'id' | 'kind' | 'holds'> & {
  readonly principal: string;
};

type CaptureDisk = z.infer<typeof CapturedDisk>;

type CopyUnderTurn = (copy: () => Promise<number>) => Promise<CaptureDisk>;

type ParkedEntry = Pick<
  ReturnType<OperationRunner<ImpTransaction>['listParked']>[number],
  'id' | 'kind' | 'params' | 'targetId'
>;

interface AbandonedCapture {
  readonly id: string;
  readonly operationID: string;
}

interface ActiveCapture {
  readonly copy: CopyUnderTurn;
  failure: Error | undefined;
}

interface CaptureDeps {
  readonly db: ImpDatabase;
  readonly kind: SavedFiles['kind'];
  readonly transactions: Transactions;
  readonly files: Pick<Files, 'holdFiles'>;
  readonly storage: Pick<FileStorage, 'remove'> & {
    readonly copy: (stageKey: string, impID: string, signal: AbortSignal) => Promise<number>;
    readonly flush: (stageKey: string) => Promise<void>;
    readonly rename: (stageKey: string, storageKey: string) => Promise<void>;
  };
  readonly gate: { readonly join: <T>(work: () => Promise<T>) => Promise<T> };
  readonly onPublished: (trx: ImpTransaction, atMs: number, id: string) => Promise<void>;
  readonly isRoomFailure: (error: unknown) => boolean;
  readonly findRunner: () => Pick<OperationRunner<ImpTransaction>, 'start' | 'run'>;
}

export function createCaptureOperation(deps: Readonly<CaptureDeps>) {
  const live = new Map<string, ActiveCapture>();

  const schema = Params.extend({ kind: z.literal(deps.kind) });

  const definition = defineOperation<CaptureParams, ImpTransaction>({
    kind: CAPTURE_KIND,
    parseParams: (value) => schema.parse(value),
    steps: {
      stage: {
        onRestart: 'fail',
        start: (ctx) => {
          if (!live.has(ctx.params.id)) {
            throw new OperationStepError('FREEZE_LOST', 'The original capture turn is gone.');
          }

          const keys = buildArrivalKeys(ctx.operationId);

          return Promise.resolve(async (trx: ImpTransaction) => {
            await trx
              .insertInto('artifact_arrivals')
              .values({ id: ctx.params.id, stage_key: keys.stage, storage_key: keys.final })
              .execute();
          });
        },
        run: async (ctx) => {
          const capture = live.get(ctx.params.id);

          invariant(capture, 'The original capture turn is required.');

          const keys = buildArrivalKeys(ctx.operationId);

          try {
            const disk = await capture.copy(() => {
              ctx.signal.throwIfAborted();

              return deps.storage.copy(keys.stage, ctx.params.impID, ctx.signal);
            });

            ctx.signal.throwIfAborted();

            await deps.storage.flush(keys.stage);

            return { result: disk };
          } catch (error) {
            const failure =
              deps.isRoomFailure(error) && !isImpdError(error, 'DISK_FULL')
                ? buildDiskFullError(ctx.params.id, error)
                : error;

            capture.failure = failure instanceof Error ? failure : undefined;

            if (failure instanceof ImpdError && typeof failure.code === 'string') {
              throw new OperationStepError(failure.code, failure.message, { cause: failure });
            }

            throw failure instanceof Error
              ? failure
              : new Error('Capture failed.', { cause: failure });
          }
        },
        undo: async (ctx) => {
          const keys = buildArrivalKeys(ctx.operationId);

          await deps.gate.join(() => discardCapture(deps.storage, deps.db, ctx.params.id, keys));

          return (trx) => removeArrivalRow(trx, ctx.params.id, keys.stage);
        },
      },
      commit: {
        kind: 'final',
        onRestart: 'rerun',
        refreshOnRetry: true,
        run: async (ctx) => {
          const keys = buildArrivalKeys(ctx.operationId);
          const priorFailure = DiskFullCommit.safeParse(ctx.undoRecord);

          if (priorFailure.success) {
            return failFullCommit(deps.storage, ctx.params.id, keys, priorFailure.data);
          }

          const operation = await readOperation(deps.db, ctx.operationId);

          const disk = CapturedDisk.parse(operation?.result);
          const params = ctx.params;
          const id = toTagged<FilesID>(params.id);

          const publish = async (trx: Trx, atMs: number) => {
            ctx.signal.throwIfAborted();

            const db = deps.transactions.read(trx);

            const published = await readPublishedKey(db, id);

            if (published !== undefined) {
              invariant(published === keys.final, `Capture ${id} has another storage key.`);

              return null;
            }

            const owner = await db
              .selectFrom('imps')
              .select('id')
              .where('id', '=', params.impID)
              .executeTakeFirst();

            if (owner === undefined) {
              return buildRefused('NOT_FOUND', `The imp ${params.impID} was removed.`);
            }

            const arrival = await db
              .selectFrom('artifact_arrivals')
              .select('id')
              .where('id', '=', id)
              .where('stage_key', '=', keys.stage)
              .where('storage_key', '=', keys.final)
              .executeTakeFirst();

            invariant(arrival, `Capture ${id} lost its arrival.`);

            await deps.transactions.write(trx, async (active) => {
              active.markMutation();

              await active.db
                .insertInto('artifacts')
                .values({
                  id,
                  kind: params.kind,
                  origin_imp_id: params.impID,
                  storage_key: keys.final,
                  state: 'ready',
                  parts: '["disk"]',
                  meta: JSON.stringify({
                    diskBytes: params.diskBytes,
                    identity: { origin: params.impID, wasPending: disk.wasPending },
                  }),
                  size_bytes: disk.sizeBytes,
                  created_at: atMs,
                  last_used_at: atMs,
                })
                .execute();
            });

            for (const hold of params.holds) {
              const refused = await deps.files.holdFiles(trx, id, {
                holder: toTagged<Holder>(hold.holder),
                ...(hold.label === null ? {} : { label: hold.label }),
              });

              if (refused !== null) {
                return refused;
              }
            }

            return deps.transactions.write(trx, async (active) => {
              await deps.storage.rename(keys.stage, keys.final);
              await deps.onPublished(active.db, atMs, id);

              await removeArrivalRow(active.db, id, keys.stage);

              return null;
            });
          };

          const sqliteFailure: { error?: unknown } = {};

          const publication = await toSettledResult(
            deps.gate.join(() =>
              deps.transactions.transact(async (trx, atMs) => {
                try {
                  return await publish(trx, atMs);
                } catch (error) {
                  // SQLite can roll back on SQLITE_FULL. The adapter's rollback then masks it.
                  if (isSQLiteFull(error)) {
                    sqliteFailure.error = error;
                  }

                  throw error;
                }
              }),
            ),
          );

          if (publication.status === 'rejected') {
            const reason = sqliteFailure.error ?? publication.reason;

            if (!isSQLiteFull(reason) && !deps.isRoomFailure(reason)) {
              throw reason instanceof Error
                ? reason
                : new Error('Capture publication failed.', { cause: reason });
            }

            const error = buildDiskFullError(id, reason);
            const failure = { code: error.code, why: error.message };
            const capture = live.get(id);

            if (capture !== undefined) {
              capture.failure = error;
            }

            await ctx.writeUndo(failure);

            return failFullCommit(deps.storage, id, keys, failure);
          }

          const refusal = publication.value;

          if (isRefused(refusal)) {
            const capture = live.get(id);

            if (capture !== undefined) {
              capture.failure = new ImpdError(refusal.code, { message: refusal.message });
            }

            return { kind: 'unchanged', why: refusal.message };
          }

          return { kind: 'done' };
        },
      },
    },
  });

  const capture = (
    request: CaptureParams & Pick<CaptureDiskRequest, 'principal'>,
    copy: CopyUnderTurn,
  ): Promise<void> =>
    deps.gate.join(async () => {
      const { principal, ...params } = request;
      const active: ActiveCapture = { copy, failure: undefined };

      invariant(!live.has(params.id), `Capture ${params.id} is already active.`);

      live.set(params.id, active);

      try {
        const runner = deps.findRunner();

        const queued = await runner.start(definition, {
          params,
          targetId: params.impID,
          principal,
          parentId: null,
          retryKey: null,
          undoRecord: {},
        });

        await runner.run(queued.operationId);

        const ended = await readOperation(deps.db, queued.operationId);

        if (ended?.state !== 'succeeded') {
          throw (
            active.failure ??
            (ended?.error === null || ended?.error === undefined
              ? new Error('Capture did not finish.')
              : new ImpdError(ended.error.code, { message: ended.error.message }))
          );
        }
      } finally {
        live.delete(params.id);
      }
    });

  const pickAbandoned = (entry: ParkedEntry): AbandonedCapture | null => {
    const params = entry.kind === CAPTURE_KIND ? schema.safeParse(entry.params).data : undefined;

    return params === undefined || params.impID !== entry.targetId
      ? null
      : { id: params.id, operationID: entry.id };
  };

  const discardAbandoned = (abandoned: AbandonedCapture) =>
    deps.gate.join(async () => {
      const keys = buildArrivalKeys(abandoned.operationID);

      await discardCapture(deps.storage, deps.db, abandoned.id, keys);
      await withImpTransaction(deps.db, (trx) => removeArrivalRow(trx, abandoned.id, keys.stage));
    });

  return {
    capture,
    definition,
    abandoned: { pick: pickAbandoned, discard: discardAbandoned },
    canUndoStage: (work: Operation | null) =>
      work?.kind === CAPTURE_KIND && work.state === 'running' && work.currentStep === 'stage',
  };
}

function buildDiskFullError(id: string, cause: unknown) {
  return new ImpdError('DISK_FULL', { message: `Not enough disk room to save ${id}.`, cause });
}

async function discardCapture(
  storage: Pick<FileStorage, 'remove'>,
  db: Pick<ImpDatabase, 'selectFrom'>,
  id: string,
  keys: ReturnType<typeof buildArrivalKeys>,
): Promise<void> {
  await storage.remove(keys.stage);

  if ((await readPublishedKey(db, id)) === undefined) {
    await storage.remove(keys.final);
  }
}

async function readPublishedKey(db: Pick<ImpDatabase, 'selectFrom'>, id: string) {
  const row = await db
    .selectFrom('artifacts')
    .select('storage_key')
    .where('id', '=', id)
    .executeTakeFirst();

  return row?.storage_key;
}

async function removeArrivalRow(trx: ImpTransaction, id: string, stageKey: string): Promise<void> {
  await trx
    .deleteFrom('artifact_arrivals')
    .where('id', '=', id)
    .where('stage_key', '=', stageKey)
    .execute();
}

function failFullCommit(
  storage: Pick<FileStorage, 'remove'>,
  id: string,
  keys: ReturnType<typeof buildArrivalKeys>,
  failure: z.infer<typeof DiskFullCommit>,
): FinalStepOutput<ImpTransaction> {
  return {
    kind: 'failed',
    ...failure,
    write: async (trx) => {
      await discardCapture(storage, trx, id, keys);
      await removeArrivalRow(trx, id, keys.stage);
    },
  };
}
