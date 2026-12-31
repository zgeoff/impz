import type { ImpEventDetail } from '@impz/api';
import { OperationStepError, readOperation } from '@impz/durable';
import type { Operation } from '@impz/durable';
import { getErrorMessage } from '@impz/shared';
import { ignoreRejection, toSettledResult } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { ImpdError } from '../../platform/errors/impd-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { ObservedImpFact, WriteWithFact } from '../state/types';
import { writeImpFact } from '../state/write-imp-fact';
import { toHeldRecord } from '../turns/to-held-record';
import type { HeldRecord } from '../turns/types';
import { START_PARAM } from './constants';
import { findBootFailure } from './find-boot-failure';
import { findStuckCreate } from './find-stuck-create';
import { growNewDisk } from './grow-new-disk';
import { readDiskSourceKey } from './read-disk-source-key';
import type { BootFailure, CreateDiskSizing, CreateSteps, HeldCreate } from './types';
import { writeCreateRecord } from './write-create-record';

interface NewBootOptions {
  readonly isRefusalKept: false;
  readonly isResumed: boolean;
  readonly signal: AbortSignal;
  readonly prepareFailure: (error: unknown) => Promise<WriteWithFact>;
}

// The saved memory of an imp that starts asleep, in place of a boot
interface NewImpMemory {
  readonly probe: (impId: string) => Promise<boolean>;

  // makes the memory ready for the imp's first wake; safe to repeat
  readonly setUp: (imp: HeldRecord) => Promise<void>;
  readonly readDetail: (impId: string) => Promise<ImpEventDetail>;
}

interface CreateStepDeps {
  readonly db: ImpDatabase;
  readonly now: () => number;
  readonly addSlot: (slot: number) => Promise<void>;

  // ends each VM that a cut run may have left, then removes what it left of the disk
  readonly clearDisk: (imp: HeldRecord) => Promise<void>;
  readonly createDisk: (id: string, storageKey: string) => Promise<void>;

  // lets go of the files that the disk was copied from, when the storage can do without them
  readonly releaseDiskSource: (trx: ImpTransaction, id: string) => Promise<void>;
  readonly diskSizing: CreateDiskSizing;
  readonly bootImp: (
    imp: HeldRecord,
    diskReady: Promise<unknown>,
    options: NewBootOptions,
  ) => Promise<HeldRecord>;
  readonly updateState: (
    imp: HeldRecord,
    fact: ObservedImpFact,
    writeAlso: WriteWithFact,
  ) => Promise<HeldRecord>;

  readonly memory: NewImpMemory;

  // removes the imp and everything it claimed
  readonly removeImp: (imp: HeldRecord) => Promise<void>;
  readonly held: ReadonlyMap<string, HeldCreate>;
}

export function createCreateSteps(deps: Readonly<CreateStepDeps>): CreateSteps {
  const getHeld = (impId: string | null): HeldCreate => {
    const create = impId === null ? undefined : deps.held.get(impId);

    invariant(create !== undefined, `the create of imp ${String(impId)} runs without its lock`);

    return create;
  };

  const writeFailure = (
    ctx: Readonly<{ targetId: string | null; signal: AbortSignal }>,
    error: unknown,
  ): void => {
    // a cancel or a stop of impd aborts the step, which is no failure of it
    if (ctx.signal.aborted) {
      return;
    }

    getHeld(ctx.targetId).failure = error;

    getImpdLogger('imps').warning('the create of imp {impId} failed: {error}', {
      impId: ctx.targetId,
      error: getErrorMessage(error),
    });
  };

  // the imp as its row is now, under the lock that the create holds
  const readHeldImp = async (create: HeldCreate): Promise<HeldRecord> => {
    const row = await readImpById(deps.db, create.imp.id);

    invariant(row !== undefined, `imp ${create.imp.id} went while its create held its lock`);

    return toHeldRecord(create.imp, row);
  };

  const readCreate = async (id: string): Promise<Operation> => {
    const operation = await readOperation(deps.db, id);

    invariant(operation !== null, `create ${id} went while it ran`);

    return operation;
  };

  const createDiskCopy = async (create: HeldCreate, imp: HeldRecord): Promise<void> => {
    const started = performance.now();

    const storageKey = await readDiskSourceKey(deps.db, imp);

    if (create.isResumed) {
      await deps.clearDisk(imp);
    }

    await deps.createDisk(imp.id, storageKey);

    create.hasDisk = true;
    create.timing.cloneMs = Math.round(performance.now() - started);

    getImpdLogger('imps')
      .with({ imp: imp.name })
      .info('disk cloned in {cloneMs}ms', { cloneMs: String(create.timing.cloneMs) });
  };

  const bootNewImp = async (
    create: HeldCreate,
    imp: HeldRecord,
    operation: Operation,
    signal: AbortSignal,
  ): Promise<void> => {
    // The boot that a restart cut may have written the disk, so it starts from a new copy
    if (!create.hasDisk) {
      await createDiskCopy(create, imp);
    }

    const bootStarted = performance.now();
    const timing = { sizeMs: 0 };

    const sizeDisk = async (): Promise<void> => {
      await growNewDisk(deps.diskSizing, imp, {
        diskBytes: imp.diskBytes,
        isGrowPending: imp.isDiskGrowPending,
      });

      timing.sizeMs = Math.round(performance.now() - bootStarted);
    };

    const sizing = sizeDisk();

    ignoreRejection(sizing, 'the boot reads the same promise');

    try {
      await deps.bootImp(imp, sizing, {
        isRefusalKept: false,
        isResumed: create.isResumed,
        signal,
        prepareFailure: async (error) => {
          const sized = await toSettledResult(sizing);

          const failure = toBootFailure(error, sized.status === 'fulfilled');

          return (trx) =>
            writeCreateRecord(trx, operation, { step: 'boot', record: { ...failure } });
        },
      });
    } finally {
      await Promise.allSettled([sizing]);
    }

    const ended = performance.now();

    getImpdLogger('imps')
      .with({ imp: imp.name })
      .info(
        'created in {totalMs}ms record={recordMs}ms clone={cloneMs}ms size={sizeMs}ms boot={bootMs}ms',
        {
          totalMs: String(Math.round(ended - create.startedAtMs)),
          recordMs: String(create.timing.recordMs ?? 0),
          cloneMs: String(create.timing.cloneMs ?? 0),
          sizeMs: String(timing.sizeMs),
          bootMs: String(Math.round(ended - bootStarted)),
        },
      );
  };

  // An imp that doesn't boot ends with the disk that it was made from
  const setUpUnbootedDisk = async (create: HeldCreate, imp: HeldRecord): Promise<void> => {
    if (!create.hasDisk) {
      await createDiskCopy(create, imp);
    }

    await growNewDisk(deps.diskSizing, imp, {
      diskBytes: imp.diskBytes,
      isGrowPending: imp.isDiskGrowPending,
    });
  };

  const finishStoppedImp = async (create: HeldCreate, imp: HeldRecord): Promise<void> => {
    await setUpUnbootedDisk(create, imp);

    await deps.updateState(imp, { kind: 'stopped' }, () => Promise.resolve());
  };

  const setUpSleepingImp = async (create: HeldCreate, imp: HeldRecord): Promise<void> => {
    await setUpUnbootedDisk(create, imp);

    await deps.memory.setUp(imp);
  };

  const startNewImp = async (
    create: HeldCreate,
    imp: HeldRecord,
    operation: Operation,
    signal: AbortSignal,
  ): Promise<void> => {
    const hasMemory = await deps.memory.probe(imp.id);

    await (hasMemory ? setUpSleepingImp(create, imp) : bootNewImp(create, imp, operation, signal));
  };

  return {
    setUpDisk: async (ctx) => {
      try {
        const create = getHeld(ctx.targetId);

        const imp = await readHeldImp(create);

        create.timing.recordMs = Math.round(performance.now() - create.startedAtMs);

        // the slot's firewall is in place before anything can bring its tap up
        await deps.addSlot(imp.slot);

        await createDiskCopy(create, imp);
      } catch (error) {
        writeFailure(ctx, error);
        throw toStepError(error);
      }
    },

    // A create that is cancelled, refused or left with a broken disk leaves nothing of its imp.
    removeUnfinished: async (ctx) => {
      const create = ctx.targetId === null ? undefined : deps.held.get(ctx.targetId);

      if (create === undefined) {
        return;
      }

      const imp = await readHeldImp(create);

      try {
        await deps.removeImp(imp);
      } catch (error) {
        const message = getErrorMessage(error);

        getImpdLogger('imps')
          .with({ imp: imp.name })
          .warning('could not remove the imp of a failed create: {message}', { message });

        const operation = await readCreate(ctx.operationId);

        if (findStuckCreate(operation) === null) {
          const ending = operation.error;

          invariant(ending !== null, `create ${operation.id} cleans up with no error`);

          // the imp stays where a person can see it, and the create has ended for its caller
          await deps.updateState(
            imp,
            { kind: 'failed', error: toFirstLine(message) },
            (trx, atMs) =>
              writeCreateRecord(trx, operation, {
                step: 'disk',
                record: { stuck: { ...ending, atMs } },
              }),
          );
        }

        throw error;
      }
    },

    // A guest that didn't come up leaves the imp in `error`, for the next step to end the create
    boot: async (ctx) => {
      const create = getHeld(ctx.targetId);

      const imp = await readHeldImp(create);
      const queued = await readCreate(ctx.operationId);

      const start = () =>
        ctx.params[START_PARAM] === 'stopped'
          ? finishStoppedImp(create, imp)
          : startNewImp(create, imp, queued, ctx.signal);

      // in any later state the boot has ended, and a restart came before the step did
      const booted = imp.state === 'creating' ? await toSettledResult(start()) : null;

      if (booted?.status === 'rejected') {
        writeFailure(ctx, booted.reason);
      }

      const operation = await readCreate(ctx.operationId);

      const failure = findBootFailure(operation);

      if (failure !== null) {
        if (!failure.keepsImp) {
          throw new OperationStepError(failure.code, failure.message);
        }
      } else if (booted?.status === 'rejected') {
        // refused before it started
        throw toStepError(booted.reason);
      }
    },
    finish: async (ctx) => {
      const imp = await readHeldImp(getHeld(ctx.targetId));
      const operation = await readCreate(ctx.operationId);

      const failure = findBootFailure(operation);

      // the boot step ended with no boot, so the imp starts asleep
      if (failure === null && imp.state === 'creating') {
        const detail = await deps.memory.readDetail(imp.id);

        return {
          kind: 'done',
          write: async (trx) => {
            const at = deps.now();

            const asleep = await writeImpFact(trx, {
              id: imp.id,
              at,
              fact: { kind: 'sleeping', vmID: null, detail, sleptAt: new Date(at) },
            });

            invariant(asleep, `imp ${imp.id} changed while its create held its lock`);

            await deps.releaseDiskSource(trx, imp.id);
          },
        };
      }

      if (failure === null && imp.state !== 'error') {
        return { kind: 'done', write: (trx) => deps.releaseDiskSource(trx, imp.id) };
      }

      return {
        kind: 'failed',
        code: failure?.code ?? 'CREATE_FAILED',
        why: failure?.message ?? imp.error ?? 'the boot failed',
        write: (trx) => deps.releaseDiskSource(trx, imp.id),
      };
    },
  };
}

// A boot that these stop never leaves the imp, so the same create can run again
const REFUSAL_CODES = new Set(['RAM_BUDGET_EXCEEDED', 'SERVICE_UNAVAILABLE']);

function toBootFailure(error: unknown, isDiskWhole: boolean): BootFailure {
  const failure = toStepError(error);

  return {
    code: failure.code,
    message: failure.message,
    keepsImp: isDiskWhole && !REFUSAL_CODES.has(failure.code),
  };
}

// The operation keeps the failure's code and the first line of its message, which is what an imp's
// row keeps of a failure too
function toStepError(error: unknown): OperationStepError {
  const code = error instanceof ImpdError ? String(error.code) : 'CREATE_FAILED';

  return new OperationStepError(code, toFirstLine(getErrorMessage(error)), { cause: error });
}

function toFirstLine(message: string): string {
  return message.split('\n')[0] ?? '';
}
