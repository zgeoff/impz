import { formatImpRef } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { toSettledResult } from '@zgeoff/std';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { formatImpTarget, readImpByTarget } from '../../platform/db/read-imp-by-target';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import { requireApprovedPlacement } from '../../platform/db/require-approved-placement';
import { requireLiveCredential } from '../../platform/db/require-live-credential';
import type { LiveCredential } from '../../platform/db/types';
import {
  buildMovingError,
  buildNotFoundError,
  isMovingError,
} from '../../platform/errors/build-not-found-error';
import { ImpdError, isImpdError } from '../../platform/errors/impd-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { TryResult } from '../../platform/process/keyed-mutex';
import { withImpLogContext } from '../../platform/process/with-imp-log-context';
import { createImpRepair } from '../repair/create-imp-repair';
import { createTurns } from './create-turns';
import type { ForkSource, HeldRecord } from './types';

interface TurnContext {
  readonly db: ImpDatabase;
  readonly now: () => number;
  readonly storageGate: {
    readonly join: <T>(task: () => Promise<T>) => Promise<T>;
    readonly tryJoin: <T>(task: () => Promise<T>) => Promise<TryResult<T>>;
  };
  readonly listParked: () => readonly {
    readonly id: string;
    readonly canRetry: boolean;
    readonly impIds: readonly string[];
    readonly why: string;
  }[];
}

type CheckLiveness = (imp: HeldRecord) => Promise<ImpRecord>;

const UNAVAILABLE: unique symbol = Symbol('unavailable');

interface WithImpOptions {
  readonly fork?: ForkSource;
  readonly signal?: AbortSignal;
  readonly isMove?: boolean;
  readonly removal?: 'ordinary' | 'internal';
  readonly isSettings?: boolean;
  readonly retryId?: string;
}

export interface ImpTurns {
  readonly stopAdmission: () => void;
  readonly requireAdmission: () => void;
  readonly withShutdownTurns: (
    imps: readonly ImpRecord[],
    action: (imp: HeldRecord) => Promise<void>,
  ) => Promise<void>;
  readonly readImpForView: (target: ImpTarget) => Promise<ImpRecord>;
  readonly findImp: (target: ImpTarget) => Promise<ImpRecord>;

  // `live` is the caller as the turn's credential check read it, for an action that decides again;
  // undefined when the target names no caller
  readonly withImp: <T>(
    target: ImpTarget,
    action: (imp: HeldRecord, live: LiveCredential | undefined) => Promise<T>,
    options?: WithImpOptions,
  ) => Promise<T>;

  readonly withImpId: <T>(
    id: string,
    action: (imp: HeldRecord | undefined) => Promise<T>,
    options?: WithImpOptions,
  ) => Promise<T>;

  // `insert` checks the caller's credential first in the transaction that writes the imp
  readonly withNewImp: <T>(
    id: string,
    insert: () => Promise<ImpRecord>,
    action: (imp: HeldRecord) => Promise<T>,
  ) => Promise<T>;

  readonly tryWithImp: <T>(
    id: string,
    action: (imp: HeldRecord | undefined) => Promise<T>,
    options?: WithImpOptions,
  ) => Promise<TryResult<T>>;

  readonly repairImp: (id: string) => Promise<ImpRecord | null>;
  readonly requireOutsideTransaction: () => void;
  readonly observeActivity: (id: string) => ReturnType<ReturnType<typeof createTurns>['observe']>;
  readonly observeTurn: (
    id: string,
    mode: 'now' | 'wait' | 'wake',
  ) => ReturnType<ReturnType<typeof createTurns>['observe']>;
  readonly isTaken: (id: string) => boolean;

  readonly countQueued: (id: string) => number;

  readonly waitForAll: () => Promise<void>;
}

export function createImpTurns(context: TurnContext, checkLiveness: CheckLiveness): ImpTurns {
  const turns = createTurns((held, requested) => {
    getImpdLogger('imps').warning(
      'nested wait for imp {requested} while holding {held}: {caller}',
      {
        held,
        requested,
        caller: new Error('nested imp wait').stack,
      },
    );
  });

  const runAbout = <T>(imp: ImpRecord, action: (imp: HeldRecord) => Promise<T>) =>
    turns.withRecord(imp, (held) => withImpLogContext(held.name, () => action(held)));

  const runJoined = <T>(task: () => Promise<T>) => context.storageGate.join(task);

  const repair = createImpRepair({
    db: context.db,
    tryWithImp: (id, work) => turns.tryWithImp(id, work, true),
    tryJoin: (work) => {
      turns.requireOutsideTransaction();

      return context.storageGate.tryJoin(work);
    },
    withRecord: runAbout,
    checkLiveness,
  });

  const requireAvailable = (id: string, retryId?: string): void => {
    const entries = context.listParked();

    if (
      retryId !== undefined &&
      entries.some((entry) => entry.id === retryId && entry.canRetry && entry.impIds.includes(id))
    ) {
      return;
    }

    const parked = entries.find((entry) => entry.impIds.includes(id));

    if (parked !== undefined) {
      throw new ImpdError('PARKED', {
        message: `operation ${parked.id} is parked: ${parked.why}. Only remove works on this imp`,
        data: { operationId: parked.id, why: parked.why },
      });
    }
  };

  const readUnderTurn = async (
    id: string,
    options: WithImpOptions,
  ): Promise<ImpRecord | undefined> => {
    if (options.removal !== 'ordinary' && options.isSettings !== true) {
      requireAvailable(id, options.retryId);
    }

    // Removal owns the VM and its memory even between the stop and row commits.
    const live = await (options.removal === undefined
      ? repair.readUnderTurn(id)
      : readImpById(context.db, id));

    if (live !== undefined && live.moveState !== null && options.isMove !== true) {
      throw buildMovingError(formatImpRef(live));
    }

    return live;
  };

  const readImp = async (target: ImpTarget): Promise<ImpRecord> => {
    turns.requireAdmission();

    const imp = await readImpByTarget(context.db, target);

    turns.requireAdmission();

    if (imp === undefined) {
      throw buildNotFoundError('imp', formatImpTarget(target));
    }

    return imp;
  };

  const collectRemovalIds = (id: string) =>
    context
      .listParked()
      .filter((entry) => entry.impIds.includes(id))
      .flatMap((entry) => entry.impIds);

  const withRemovalTurns = async <T>(
    id: string,
    action: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> => {
    const ids = collectRemovalIds(id);
    const retry = Symbol('retry');

    const result = await turns.withImp<T | typeof retry>(
      id,
      () =>
        collectRemovalIds(id).every((key) => key === id || ids.includes(key))
          ? action()
          : Promise.resolve(retry),
      { signal, together: ids },
    );

    return result === retry ? withRemovalTurns(id, action, signal) : result;
  };

  const readAvailable = async (target: ImpTarget) => {
    const found = await readImp(target);

    requireAvailable(found.id);

    return found;
  };

  return {
    requireAdmission: turns.requireAdmission,
    stopAdmission: () => {
      turns.stopAdmission(new ImpdError('SERVICE_UNAVAILABLE', { message: 'impd is stopping' }));
    },
    withShutdownTurns: async (imps, action) => {
      const results = await Promise.allSettled(
        imps.map(async (imp) => {
          try {
            await turns.withImp(
              imp.id,
              () =>
                runJoined(async () => {
                  const fresh = await readUnderTurn(imp.id, { isMove: true });

                  if (fresh?.state === 'running') {
                    await runAbout(fresh, action);
                  }
                }),
              { isShutdown: true },
            );
          } catch (error) {
            if (!isImpdError(error, 'PARKED') || imp.vmId !== null) {
              throw error;
            }
          }
        }),
      );

      const failed = results.find((entry) => entry.status === 'rejected');

      if (failed !== undefined) {
        throw failed.reason;
      }
    },
    readImpForView: async (target) => {
      turns.requireOutsideTransaction();

      const found = await readImp(target);
      const result = await toSettledResult(repair.repairImp(found.id));

      if (result.status === 'rejected') {
        getImpdLogger('imps')
          .with({ imp: found.id })
          .warning('could not repair imp: {error}', {
            error: getErrorMessage(result.reason),
          });
      }

      const imp =
        result.status === 'fulfilled' ? result.value : await readImpById(context.db, found.id);

      if (imp === null || imp === undefined) {
        throw buildNotFoundError('imp', formatImpTarget(target));
      }

      return imp;
    },
    findImp: readAvailable,
    withImp: async <T>(
      target: ImpTarget,
      action: (imp: HeldRecord, live: LiveCredential | undefined) => Promise<T>,
      options: WithImpOptions = {},
    ) => {
      turns.requireOutsideTransaction();

      const found = await readImp(target);

      if (options.fork !== undefined && options.fork.sourceID !== found.id) {
        throw buildNotFoundError('imp', formatImpTarget(target));
      }

      const takeTurn = (id: string, task: () => Promise<T>) =>
        options.removal === 'ordinary'
          ? withRemovalTurns(id, task, options.signal)
          : turns.withImp(id, task, { signal: options.signal, fork: options.fork });

      return takeTurn(found.id, () =>
        runJoined(async () => {
          const imp = await readUnderTurn(found.id, options);

          if (imp === undefined) {
            throw buildNotFoundError('imp', formatImpTarget(target));
          }

          // The call's one credential check: after the waits for the turn and the storage gate, and
          // after the fresh read with its repair, which is impd's own and runs whole either way.
          const live =
            target.caller === undefined
              ? undefined
              : await requireLiveCredential(context.db, target.caller, context.now());

          // the imp may have moved, or been relabelled, while this call waited
          if (target.approved !== undefined) {
            requireApprovedPlacement(imp, target.approved);
          }

          try {
            return await runAbout(imp, (locked) => action(locked, live));
          } catch (error) {
            if (options.removal !== 'ordinary' && options.isSettings !== true) {
              requireAvailable(imp.id);
            }

            throw error;
          }
        }),
      );
    },
    withImpId: (id, action, options = {}) =>
      turns.withImp(
        id,
        () =>
          runJoined(async () => {
            const imp = await readUnderTurn(id, options);

            return imp === undefined ? action(undefined) : runAbout(imp, action);
          }),
        { signal: options.signal },
      ),
    withNewImp: (id, insert, action) =>
      turns.withImp(
        id,
        () =>
          runJoined(async () => {
            requireAvailable(id);

            const imp = await insert();

            return runAbout(imp, action);
          }),
        { creating: true },
      ),

    tryWithImp: async (id, action, options = {}) => {
      const result = await turns.tryWithImp(id, () =>
        runJoined(async () => {
          const imp = await readUnderTurn(id, options).catch(
            (error: unknown): typeof UNAVAILABLE => {
              if (isMovingError(error) || isImpdError(error, 'PARKED')) {
                return UNAVAILABLE;
              }

              throw error;
            },
          );

          if (imp === UNAVAILABLE) {
            return UNAVAILABLE;
          }

          return imp === undefined ? action(undefined) : runAbout(imp, action);
        }),
      );

      if (!result.ran) {
        return result;
      }

      return result.value === UNAVAILABLE ? { ran: false } : { ran: true, value: result.value };
    },
    observeActivity: (id) => turns.observe(id, true),
    observeTurn: (id, mode) => {
      if (mode !== 'now') {
        turns.checkWait(id);
      }

      return turns.observe(id);
    },
    requireOutsideTransaction: turns.requireOutsideTransaction,
    repairImp: repair.repairImp,
    isTaken: turns.isTaken,
    countQueued: turns.countQueued,
    waitForAll: turns.waitForAll,
  };
}
