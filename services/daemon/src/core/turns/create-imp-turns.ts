import { readOperation } from '@impz/durable';
import { getErrorMessage } from '@impz/shared';
import { withContext } from '@logtape/logtape';
import { toSettledResult } from '@zgeoff/std';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { formatImpTarget, readImpByTarget } from '../../platform/db/read-imp-by-target';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import {
  buildNotFoundError,
  buildStoppingError,
} from '../../platform/errors/build-not-found-error';
import { ImpdError, isImpdError } from '../../platform/errors/impd-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { TryResult } from '../../platform/process/keyed-mutex';
import { checkStoredClaim } from '../claims/check-stored-claim';
import { ImpClaimError } from '../claims/imp-claim-error';
import { REMOVE_KIND } from '../life/remove/read-open-removals';
import { createImpRepair } from '../repair/create-imp-repair';
import { buildRefused } from '../tables/refused';
import type { Refused } from '../tables/refused';
import type { CheckedTarget, RequireCheck } from '../write-imp/ask';
import type { ClaimToken } from '../write-imp/claim';
import { requireTargetCaller } from '../write-imp/require-target-caller';
import { createTurns } from './create-turns';
import type { HeldRecord } from './types';

interface TurnContext {
  readonly db: ImpDatabase;
  readonly now: () => number;
  readonly requireCheck: RequireCheck;
  readonly listParked: () => readonly {
    readonly id: string;
    readonly canRetry: boolean;
    readonly impIds: readonly string[];
    readonly why: string;
  }[];
  readonly isCut: (id: string) => boolean;
}

type CheckLiveness = (imp: HeldRecord) => Promise<ImpRecord>;

const UNAVAILABLE: unique symbol = Symbol('unavailable');

interface WithImpOptions {
  readonly signal?: AbortSignal;
  readonly removal?: 'ordinary' | 'internal';
  readonly isSettings?: boolean;
  readonly retryId?: string;
  readonly resumeRemovalId?: string;
  readonly token?: ClaimToken;
  readonly startsGuest?: boolean;
}

interface ParkedWork {
  readonly operationID: string;
  readonly why: string;
}

export interface ImpTurns {
  readonly stopAdmission: () => void;
  readonly requireAdmission: () => void;
  readonly withShutdownTurns: (
    imps: readonly ImpRecord[],
    action: (imp: HeldRecord) => Promise<void>,
  ) => Promise<void>;
  readonly readImpForView: (target: ImpTarget) => Promise<ImpRecord>;
  readonly findImp: (target: CheckedTarget) => Promise<ImpRecord>;

  readonly withImp: <T>(
    target: CheckedTarget,
    action: (imp: HeldRecord) => Promise<T>,
    options?: WithImpOptions,
  ) => Promise<T>;

  readonly withImpId: <T>(
    id: string,
    action: (imp: HeldRecord | undefined) => Promise<T>,
    options?: WithImpOptions,
  ) => Promise<T>;

  readonly withMatchTurn: <T>(
    id: string,
    action: (imp: HeldRecord | undefined) => Promise<T>,
  ) => Promise<T>;

  // `insert` checks the caller's credential first in the transaction that writes the imp
  readonly withNewImp: <T>(
    id: string,
    insert: () => Promise<ImpRecord>,
    action: (imp: HeldRecord) => Promise<T>,
    token?: ClaimToken,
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

  // the parked work on the imp; null for an imp with none
  readonly findParked: (id: string) => ParkedWork | null;

  // the refusal that parked work gives everyone who wants the imp
  readonly readParked: (id: string) => Refused | null;

  // runs the action only when the imp runs and its turn is free; `vmID` also asks for that VM
  readonly tryWhileRunning: (
    id: string,
    action: () => Promise<void>,
    vmID?: string,
  ) => Promise<boolean>;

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

  const runAbout = <T>(
    imp: ImpRecord,
    action: (imp: HeldRecord) => Promise<T>,
    token?: ClaimToken,
  ) => turns.withRecord(imp, (held) => withContext({ imp: held.name }, () => action(held)), token);

  const repair = createImpRepair({
    db: context.db,
    tryWithImp: (id, work) => {
      turns.requireOutsideTransaction();

      return turns.tryWithImp(id, work, true);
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

  const findParked = (id: string): ParkedWork | null => {
    const parked = context.listParked().find((entry) => entry.impIds.includes(id));

    return parked === undefined ? null : { operationID: parked.id, why: parked.why };
  };

  const readUnderTurn = async (
    id: string,
    options: WithImpOptions,
    isMaintenance = false,
    guest?: CheckedTarget,
  ): Promise<ImpRecord | undefined> => {
    if (!isMaintenance && context.isCut(id)) {
      throw buildStoppingError();
    }

    if (options.removal !== 'ordinary' && options.isSettings !== true) {
      requireAvailable(id, options.retryId);
    }

    // Removal owns the VM and its memory even between the stop and row commits.
    const live = await (options.removal === undefined
      ? repair.readUnderTurn(id)
      : readImpById(context.db, id));

    if (live !== undefined && guest !== undefined) {
      requireVisibleGuest(guest, live);
    }

    if (live !== undefined && !isMaintenance) {
      const use = options.startsGuest === true ? 'run' : 'turn';
      const action = options.removal === undefined ? use : 'remove';
      const refusal = checkStoredClaim(live.claim, options.token, action);
      const resumeId = options.removal === 'internal' ? options.resumeRemovalId : undefined;

      if (refusal !== null && !(await probeResumingRemoval(context.db, id, resumeId))) {
        throw new ImpClaimError(refusal);
      }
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

  const readAvailable = async (target: CheckedTarget) => {
    const found = await readImp(target);

    requireVisibleGuest(target, found);
    requireAvailable(found.id);

    return found;
  };

  const withImpId = <T>(
    id: string,
    action: (imp: HeldRecord | undefined) => Promise<T>,
    options: WithImpOptions,
    isMaintenance = false,
  ) =>
    turns.withImp(
      id,
      async () => {
        const imp = await readUnderTurn(id, options, isMaintenance);

        return imp === undefined ? action(undefined) : runAbout(imp, action, options.token);
      },
      { signal: options.signal },
    );

  const tryWithImp: ImpTurns['tryWithImp'] = async (id, action, options = {}) => {
    const result = await turns.tryWithImp(id, async () => {
      if (context.isCut(id)) {
        return UNAVAILABLE;
      }

      const imp = await readUnderTurn(id, options).catch((error: unknown): typeof UNAVAILABLE => {
        if (error instanceof ImpClaimError || isImpdError(error, 'PARKED')) {
          return UNAVAILABLE;
        }

        throw error;
      });

      if (imp === UNAVAILABLE) {
        return UNAVAILABLE;
      }

      return imp === undefined ? action(undefined) : runAbout(imp, action, options.token);
    });

    if (!result.ran) {
      return result;
    }

    return result.value === UNAVAILABLE ? { ran: false } : { ran: true, value: result.value };
  };

  return {
    requireAdmission: turns.requireAdmission,
    stopAdmission: () => {
      turns.stopAdmission(buildStoppingError());
    },
    withShutdownTurns: async (imps, action) => {
      const results = await Promise.allSettled(
        imps.map(async (imp) => {
          try {
            await turns.withImp(
              imp.id,
              async () => {
                const fresh = await readUnderTurn(imp.id, {}, true);

                if (fresh?.state === 'running') {
                  await runAbout(fresh, action);
                }
              },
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
      target: CheckedTarget,
      action: (imp: HeldRecord) => Promise<T>,
      options: WithImpOptions = {},
    ) => {
      turns.requireOutsideTransaction();

      const found = await readImp(target);

      const takeTurn = (id: string, task: () => Promise<T>) =>
        options.removal === 'ordinary'
          ? withRemovalTurns(id, task, options.signal)
          : turns.withImp(id, task, { signal: options.signal });

      const guest = options.startsGuest === true ? target : undefined;

      return takeTurn(found.id, async () => {
        const imp = await readUnderTurn(found.id, options, false, guest);

        if (imp === undefined) {
          throw buildNotFoundError('imp', formatImpTarget(target));
        }

        // The turn's credential check: after the wait for the turn, and after the fresh read with its
        // repair, which is impd's own and runs whole either way.
        await requireTargetCaller(context, target, imp);

        try {
          return await runAbout(imp, action, options.token);
        } catch (error) {
          if (options.removal !== 'ordinary' && options.isSettings !== true) {
            requireAvailable(imp.id);
          }

          throw error;
        }
      });
    },
    withImpId: (id, action, options = {}) => withImpId(id, action, options),
    withMatchTurn: (id, action) => withImpId(id, action, {}, true),
    withNewImp: (id, insert, action, token) =>
      turns.withImp(id, async () => {
        requireAvailable(id);

        const imp = await insert();

        return runAbout(imp, action, token);
      }),

    tryWithImp,
    tryWhileRunning: async (id, action, vmID) => {
      const result = await tryWithImp(id, async (imp) => {
        if (imp?.state !== 'running' || (vmID !== undefined && vmID !== imp.vmId)) {
          return false;
        }

        await action();

        return true;
      });

      return result.ran && result.value;
    },
    findParked,
    readParked: (id) => {
      const parked = findParked(id);

      return parked === null
        ? null
        : buildRefused(
            'PARKED',
            `Operation ${parked.operationID} is parked: ${parked.why}. Only remove works on this imp.`,
          );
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

function requireVisibleGuest(target: Readonly<CheckedTarget>, imp: Readonly<ImpRecord>): void {
  const isCall = target.by !== undefined || target.caller !== undefined;

  if (isCall && imp.claim?.isHidden === true) {
    throw buildNotFoundError('imp', formatImpTarget(target));
  }
}

async function probeResumingRemoval(
  db: ImpDatabase,
  impId: string,
  operationId: string | undefined,
) {
  if (operationId === undefined) {
    return false;
  }

  const work = await readOperation(db, operationId);

  return (
    work?.kind === REMOVE_KIND &&
    work.targetId === impId &&
    (work.state === 'queued' || work.state === 'running')
  );
}
