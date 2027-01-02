import { OperationStepError, defineOperation, readOperation } from '@impz/durable';
import type { FinalStepOutput, JsonValue, Operation, OperationRunner } from '@impz/durable';
import { toSettledResult, toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { isSQLiteFull } from '../../platform/db/is-sqlite-full';
import type { ImpDatabase, ImpTransaction } from '../../platform/db/open-database';
import { ImpdError, isImpdError } from '../../platform/errors/impd-error';
import { buildArrivalKeys } from '../drivers/disk/build-arrival-keys';
import { buildStoppingRefusal } from '../errors/build-stopping-refusal';
import { RefusalError } from '../errors/refusal-error';
import type { FileStorage, Files, Holder } from '../files/types';
import { withImpTransaction } from '../rows/with-imp-transaction';
import type { Transactions, Trx } from '../tables/create-transactions';
import { buildRefused, isRefused } from '../tables/refused';
import type { FilesID } from '../tables/types';
import { CAPTURE_KIND } from './read-open-captures';

export { CAPTURE_KIND } from './read-open-captures';
const CaptureHold = z.object({ holder: z.string(), label: z.string().nullable() });
const CaptureHolds = z.array(CaptureHold).min(1).readonly();

const Params = z.object({
  kind: z.enum(['checkpoint', 'backup', 'template', 'watchdog', 'move-disk']),
  id: z.string(),
  impID: z.string(),
  holds: CaptureHolds,
  diskBytes: z.int().nonnegative(),

  // Whether the copy is a step of another call, which no caller sees or cancels. When its clean-up
  // parks, it holds up nothing on the imp, unless it took the memory: the guest may still be paused.
  isHidden: z.boolean().exactOptional(),

  // what the VM driver stored to capture the guest's memory with the disk
  memory: z.record(z.string(), z.json()).exactOptional(),
});

const CapturedDisk = z.object({
  sizeBytes: z.int().nonnegative(),
  wasPending: z.boolean(),
  isSynced: z.boolean().default(true),
});

const FailedCommit = z.object({ code: z.string(), why: z.string() });

type CaptureParams = z.infer<typeof Params>;

export type CaptureDiskRequest = Pick<CaptureParams, 'id' | 'kind' | 'holds' | 'isHidden'> & {
  readonly principal: string;
  readonly disk?: 'synced' | 'best-effort';
  readonly onWarning?: (phase: 'freeze' | 'thaw', error: unknown) => void;
};

type CaptureDisk = z.infer<typeof CapturedDisk>;

interface CapturedFiles extends CaptureDisk {
  readonly storageKey: string;

  // the saved memory, which has an ID of its own
  readonly memoryID?: string;
}

interface CaptureWork {
  readonly operationID: string;
  readonly writeUndo: (record: JsonValue) => Promise<void>;
}

type CopyUnderTurn = (
  copy: () => Promise<number>,
  work: CaptureWork,
) => Promise<z.input<typeof CapturedDisk>>;

interface MemoryWork {
  readonly operationID: string;
  readonly memory: NonNullable<CaptureParams['memory']>;
}

interface SavedMemory {
  readonly id: string;
  readonly parts: readonly string[];
  readonly meta: JsonValue;
  readonly sizeBytes: number;
}

// The files and the guest of a capture that takes memory
interface CaptureMemory {
  // Leaves the guest as it was before the capture, or throws. `undoRecord` is what the copy stored.
  readonly undo: (work: MemoryWork & { readonly undoRecord: unknown }) => Promise<void>;

  // puts the files in their place, before their row; safe to repeat
  readonly finish: (work: MemoryWork) => Promise<SavedMemory>;
  readonly discard: (work: MemoryWork) => Promise<void>;
}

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
  memoryID: string | undefined;
}

interface CaptureDeps {
  readonly db: ImpDatabase;
  readonly transactions: Transactions;
  readonly files: Pick<Files, 'holdFiles'>;
  readonly storage: Pick<FileStorage, 'remove'> & {
    readonly copy: (stageKey: string, impID: string, signal: AbortSignal) => Promise<number>;
    readonly flush: (stageKey: string) => Promise<void>;
    readonly rename: (stageKey: string, storageKey: string) => Promise<void>;
  };
  readonly onPublished: (trx: ImpTransaction, atMs: number, id: string) => Promise<void>;
  readonly isRoomFailure: (error: unknown) => boolean;
  readonly findRunner: () => Pick<OperationRunner<ImpTransaction>, 'start' | 'run' | 'readParked'>;
  readonly findMemory: () => CaptureMemory;
}

interface CaptureFiles {
  readonly remove: FileStorage['remove'];
  readonly discardMemory: CaptureMemory['discard'];
}

export function createCaptureOperation(deps: Readonly<CaptureDeps>) {
  const live = new Map<string, ActiveCapture>();

  const schema = Params;

  const files: CaptureFiles = {
    remove: deps.storage.remove,
    discardMemory: (memory) => deps.findMemory().discard(memory),
  };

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
            const copyDisk = () => {
              ctx.signal.throwIfAborted();

              return deps.storage.copy(keys.stage, ctx.params.impID, ctx.signal);
            };

            const disk = await capture.copy(copyDisk, {
              operationID: ctx.operationId,
              writeUndo: ctx.writeUndo,
            });

            ctx.signal.throwIfAborted();

            await deps.storage.flush(keys.stage);

            return { result: CapturedDisk.parse(disk) };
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
          const memory = findMemoryWork(ctx);

          // the guest first, which a failed clean-up must not leave paused
          if (memory !== null) {
            await deps.findMemory().undo({ ...memory, undoRecord: ctx.undoRecord });
          }

          await discardCapture(files, deps.db, { id: ctx.params.id, keys, memory });

          return (trx) => removeArrivalRow(trx, ctx.params.id, keys.stage);
        },
      },
      commit: {
        kind: 'final',
        onRestart: 'rerun',
        refreshOnRetry: true,
        run: async (ctx) => {
          const keys = buildArrivalKeys(ctx.operationId);
          const priorFailure = FailedCommit.safeParse(ctx.undoRecord);
          const memory = findMemoryWork(ctx);
          const discarded = { id: ctx.params.id, keys, memory };

          if (priorFailure.success) {
            return failCommit(files, discarded, priorFailure.data);
          }

          const operation = await readOperation(deps.db, ctx.operationId);

          const disk = CapturedDisk.parse(operation?.result);
          const params = ctx.params;
          const id = toTagged<FilesID>(params.id);

          // ZFS copies the memory for seconds, so its files move before the transaction opens
          const finishMemory = async (): Promise<SavedMemory | null> => {
            if (memory === null || (await readPublishedKey(deps.db, id)) !== undefined) {
              return null;
            }

            const saved = await deps.findMemory().finish(memory);

            const capture = live.get(id);

            if (capture !== undefined) {
              capture.memoryID = saved.id;
            }

            return saved;
          };

          const publish = async (trx: Trx, atMs: number, savedMemory: SavedMemory | null) => {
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
                  seal_deferred: params.kind === 'checkpoint' ? 0 : 1,
                  created_at: atMs,
                  last_used_at: atMs,
                })
                .execute();

              if (savedMemory !== null) {
                await writeMemoryRow(active.db, params.impID, atMs, savedMemory);
              }
            });

            const savedIDs = savedMemory === null ? [id] : [id, toTagged<FilesID>(savedMemory.id)];

            for (const savedID of savedIDs) {
              for (const hold of params.holds) {
                const refused = await deps.files.holdFiles(trx, savedID, {
                  holder: toTagged<Holder>(hold.holder),
                  ...(hold.label === null ? {} : { label: hold.label }),
                });

                if (refused !== null) {
                  return refused;
                }
              }
            }

            return deps.transactions.write(trx, async (active) => {
              await deps.storage.rename(keys.stage, keys.final);

              if (params.kind === 'checkpoint') {
                await deps.onPublished(active.db, atMs, id);
              }

              await removeArrivalRow(active.db, id, keys.stage);

              return null;
            });
          };

          const sqliteFailure: { error?: unknown } = {};

          const publishFiles = async () => {
            const savedMemory = await finishMemory();

            return deps.transactions.transact(async (trx, atMs) => {
              try {
                return await publish(trx, atMs, savedMemory);
              } catch (error) {
                // SQLite can roll back on SQLITE_FULL. The adapter's rollback then masks it.
                if (isSQLiteFull(error)) {
                  sqliteFailure.error = error;
                }

                throw error;
              }
            });
          };

          const publication = await toSettledResult(publishFiles());

          if (publication.status === 'rejected') {
            const reason = sqliteFailure.error ?? publication.reason;
            const isFull = isSQLiteFull(reason) || deps.isRoomFailure(reason);

            const error =
              reason instanceof Error
                ? reason
                : new Error('Capture publication failed.', { cause: reason });

            if (!isFull && params.kind === 'checkpoint') {
              throw error;
            }

            const failureError = isFull ? buildDiskFullError(id, reason) : error;

            const failure = {
              code:
                failureError instanceof ImpdError && typeof failureError.code === 'string'
                  ? failureError.code
                  : 'CAPTURE_FAILED',
              why: failureError.message,
            };

            const capture = live.get(id);

            if (capture !== undefined) {
              capture.failure = failureError;
            }

            await ctx.writeUndo(failure);

            return failCommit(files, discarded, failure);
          }

          const refusal = publication.value;

          if (isRefused(refusal)) {
            const capture = live.get(id);

            if (capture !== undefined) {
              capture.failure = new RefusalError(buildRefused(refusal.code, refusal.message));
            }

            return { kind: 'unchanged', why: refusal.message };
          }

          return { kind: 'done' };
        },
      },
    },
  });

  const capture = async (
    request: CaptureParams & Pick<CaptureDiskRequest, 'principal'>,
    copy: CopyUnderTurn,
  ): Promise<CapturedFiles> => {
    const { principal, ...params } = request;
    const active: ActiveCapture = { copy, failure: undefined, memoryID: undefined };
    const isAlone = params.isHidden === true && params.memory === undefined;

    invariant(!live.has(params.id), `Capture ${params.id} is already active.`);

    live.set(params.id, active);

    try {
      const runner = deps.findRunner();

      const queued = await runner.start(definition, {
        params,
        targetId: params.kind === 'backup' || isAlone ? null : params.impID,
        principal,
        parentId: null,
        retryKey: null,
        undoRecord: {},
      });

      await runner.run(queued.operationId);

      const ended = await readOperation(deps.db, queued.operationId);

      const parked = params.memory === undefined ? null : runner.readParked(queued.operationId);

      if (parked !== null) {
        throw new ImpdError('PARKED', {
          message: `The clean-up of a failed capture is parked: ${parked.why}`,
          data: { operationID: queued.operationId, why: parked.why },
        });
      }

      const isOpen = ended?.state === 'queued' || ended?.state === 'running';

      // impd is stopping, and its next start settles the capture
      if (isOpen && runner.readParked(queued.operationId) === null) {
        throw new RefusalError(buildStoppingRefusal());
      }

      if (ended?.state === 'cancelled') {
        throw new RefusalError(
          buildRefused(
            'CANCELLED',
            'The copy of the disk was cancelled, and no files are left of it.',
          ),
        );
      }

      if (ended?.state !== 'succeeded') {
        throw (
          active.failure ??
          (ended?.error === null || ended?.error === undefined
            ? new Error('Capture did not finish.')
            : new ImpdError(ended.error.code, { message: ended.error.message }))
        );
      }

      return {
        ...CapturedDisk.parse(ended.result),
        storageKey: buildArrivalKeys(queued.operationId).final,
        ...(active.memoryID !== undefined && { memoryID: active.memoryID }),
      };
    } finally {
      live.delete(params.id);
    }
  };

  const pickAbandoned = (entry: ParkedEntry): AbandonedCapture | null => {
    const params = entry.kind === CAPTURE_KIND ? schema.safeParse(entry.params).data : undefined;

    return params === undefined || params.kind === 'backup' || params.impID !== entry.targetId
      ? null
      : { id: params.id, operationID: entry.id };
  };

  const discardAbandoned = async (abandoned: AbandonedCapture) => {
    const keys = buildArrivalKeys(abandoned.operationID);

    const operation = await readOperation(deps.db, abandoned.operationID);

    const memory =
      operation === null
        ? null
        : findMemoryWork({ operationId: operation.id, params: schema.parse(operation.params) });

    await discardCapture(files, deps.db, { id: abandoned.id, keys, memory });
    await withImpTransaction(deps.db, (trx) => removeArrivalRow(trx, abandoned.id, keys.stage));
  };

  return {
    capture,
    definition,
    abandoned: { pick: pickAbandoned, discard: discardAbandoned },
    canUndoStage: (work: Operation | null) =>
      work?.kind === CAPTURE_KIND && work.state === 'running' && work.currentStep === 'stage',
  };
}

function buildDiskFullError(id: string, cause: unknown): RefusalError {
  return new RefusalError(buildRefused('DISK_FULL', `Not enough disk room to save ${id}.`), cause);
}

function findMemoryWork(
  ctx: Readonly<{ operationId: string; params: CaptureParams }>,
): MemoryWork | null {
  const memory = ctx.params.memory;

  return memory === undefined ? null : { operationID: ctx.operationId, memory };
}

interface DiscardedCapture {
  readonly id: string;
  readonly keys: ReturnType<typeof buildArrivalKeys>;
  readonly memory: MemoryWork | null;
}

async function discardCapture(
  files: CaptureFiles,
  db: Pick<ImpDatabase, 'selectFrom'>,
  capture: DiscardedCapture,
): Promise<void> {
  await files.remove(capture.keys.stage);

  if ((await readPublishedKey(db, capture.id)) !== undefined) {
    return;
  }

  await files.remove(capture.keys.final);

  if (capture.memory !== null) {
    await files.discardMemory(capture.memory);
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

function failCommit(
  files: CaptureFiles,
  capture: DiscardedCapture,
  failure: z.infer<typeof FailedCommit>,
): FinalStepOutput<ImpTransaction> {
  return {
    kind: 'failed',
    ...failure,
    write: async (trx) => {
      await discardCapture(files, trx, capture);
      await removeArrivalRow(trx, capture.id, capture.keys.stage);
    },
  };
}

async function writeMemoryRow(
  trx: ImpTransaction,
  impID: string,
  atMs: number,
  memory: SavedMemory,
): Promise<void> {
  await trx
    .insertInto('artifacts')
    .values({
      id: memory.id,
      kind: 'sleep',
      origin_imp_id: impID,
      storage_key: memory.id,
      state: 'ready',
      parts: JSON.stringify(memory.parts),
      meta: JSON.stringify(memory.meta),
      size_bytes: memory.sizeBytes,
      created_at: atMs,
      last_used_at: atMs,
    })
    .execute();
}
