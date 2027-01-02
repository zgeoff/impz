import { readOperation } from '@impz/durable';
import { getErrorMessage } from '@impz/shared';
import type { TryResult } from '@impz/shared/limits/keyed-mutex';
import { withContext } from '@logtape/logtape';
import { toSettledResult } from '@zgeoff/std';
import type { ImpDatabase } from '../../platform/db/open-database';
import { ImpdError, isImpdError } from '../../platform/errors/impd-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { checkStoredClaim } from '../claims/check-stored-claim';
import { buildNotFoundRefusal } from '../errors/build-not-found-refusal';
import { buildStoppingRefusal } from '../errors/build-stopping-refusal';
import { withRefusalAnswer } from '../errors/with-refusal-answer';
import { REMOVE_KIND } from '../life/remove/read-open-removals';
import { createImpRepair } from '../repair/create-imp-repair';
import { readImpById } from '../rows/list-imps';
import type { ImpRecord } from '../rows/list-imps';
import { buildRefused, isRefused } from '../tables/refused';
import type { Refused } from '../tables/refused';
import type { CallAsk, CheckAsk } from '../write-imp/ask';
import { checkAskAllowed } from '../write-imp/check-ask-allowed';
import type { ClaimToken } from '../write-imp/claim';
import { formatAskedImp } from '../write-imp/format-asked-imp';
import type { Turns } from './create-turns';
import type { HeldRecord } from './types';

interface TurnContext {
  readonly turns: Turns;
  readonly db: ImpDatabase;
  readonly checkAsk: CheckAsk;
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
  readonly checkAdmission: () => Refused | null;
  readonly withShutdownTurns: (
    imps: readonly ImpRecord[],
    action: (imp: HeldRecord) => Promise<void>,
  ) => Promise<void>;
  readonly readImpForView: (ask: Pick<CallAsk, 'id' | 'reference'>) => Promise<ImpRecord | Refused>;
  readonly findImp: (ask: CallAsk) => Promise<ImpRecord | Refused>;

  readonly withImp: <T>(
    ask: CallAsk,
    action: (imp: HeldRecord) => Promise<T>,
    options?: WithImpOptions,
  ) => Promise<T | Refused>;

  readonly withImpId: <T>(
    id: string,
    action: (imp: HeldRecord | undefined) => Promise<T>,
    options?: WithImpOptions,
  ) => Promise<T | Refused>;

  readonly withMatchTurn: <T>(
    id: string,
    action: (imp: HeldRecord | undefined) => Promise<T>,
  ) => Promise<T | Refused>;

  // `insert` checks the caller's credential first in the transaction that writes the imp
  readonly withNewImp: <T>(
    id: string,
    insert: () => Promise<ImpRecord | Refused>,
    action: (imp: HeldRecord) => Promise<T>,
    token?: ClaimToken,
  ) => Promise<T | Refused>;

  // leaves the imp alone when its turn is taken, or when it would be refused
  readonly tryWithImp: <T>(
    id: string,
    action: (imp: HeldRecord | undefined) => Promise<T>,
    options?: WithImpOptions,
  ) => Promise<TryResult<T>>;

  readonly repairImp: (id: string) => Promise<ImpRecord | null>;
  readonly requireOutsideTransaction: () => void;
  readonly observeActivity: (id: string) => ReturnType<Turns['observe']>;
  readonly observeTurn: (id: string, mode: 'now' | 'wait' | 'wake') => ReturnType<Turns['observe']>;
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
  const turns = context.turns;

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
        data: { operationID: parked.id, why: parked.why },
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
    guest?: CallAsk,
  ): Promise<ImpRecord | Refused | undefined> => {
    if (!isMaintenance && context.isCut(id)) {
      return buildStoppingRefusal();
    }

    if (options.removal !== 'ordinary' && options.isSettings !== true) {
      requireAvailable(id, options.retryId);
    }

    // Removal owns the VM and its memory even between the stop and row commits.
    const live = await (options.removal === undefined
      ? repair.readUnderTurn(id)
      : readImpById(context.db, id));

    if (live === undefined) {
      return undefined;
    }

    const hidden = guest === undefined ? null : checkVisibleGuest(guest, live);

    if (hidden !== null) {
      return hidden;
    }

    if (!isMaintenance) {
      const use = options.startsGuest === true ? 'run' : 'turn';
      const action = options.removal === undefined ? use : 'remove';
      const refusal = checkStoredClaim(live.claim, options.token, action);
      const resumeId = options.removal === 'internal' ? options.resumeRemovalId : undefined;

      if (refusal !== null && !(await probeResumingRemoval(context.db, id, resumeId))) {
        return refusal;
      }
    }

    return live;
  };

  const readImp = async (ask: Pick<CallAsk, 'id' | 'reference'>): Promise<ImpRecord | Refused> => {
    const closed = turns.checkAdmission();

    if (closed !== null) {
      return closed;
    }

    const imp = await readImpById(context.db, ask.id);

    return (
      turns.checkAdmission() ?? imp ?? buildNotFoundRefusal('imp', formatAskedImp(ask, undefined))
    );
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
  ): Promise<T | Refused> => {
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

  const readAvailable = async (ask: CallAsk) => {
    const found = await readImp(ask);

    if (isRefused(found)) {
      return found;
    }

    const hidden = checkVisibleGuest(ask, found);

    if (hidden !== null) {
      return hidden;
    }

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

        if (isRefused(imp)) {
          return imp;
        }

        return imp === undefined ? action(undefined) : runAbout(imp, action, options.token);
      },
      { signal: options.signal },
    );

  const tryWithImp: ImpTurns['tryWithImp'] = async (id, action, options = {}) => {
    const result = await turns.tryWithImp(id, async () => {
      const imp = await readUnderTurn(id, options).catch((error: unknown): typeof UNAVAILABLE => {
        if (isImpdError(error, 'PARKED')) {
          return UNAVAILABLE;
        }

        throw error;
      });

      if (imp === UNAVAILABLE || isRefused(imp)) {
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
    checkAdmission: turns.checkAdmission,
    stopAdmission: () => {
      turns.stopAdmission(buildStoppingRefusal());
    },
    withShutdownTurns: async (imps, action) => {
      const results = await Promise.allSettled(
        imps.map(async (imp) => {
          try {
            await turns.withImp(
              imp.id,
              async () => {
                const fresh = await readUnderTurn(imp.id, {}, true);

                if (!isRefused(fresh) && fresh?.state === 'running') {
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
    readImpForView: async (ask) => {
      turns.requireOutsideTransaction();

      const found = await readImp(ask);

      if (isRefused(found)) {
        return found;
      }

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

      return imp ?? buildNotFoundRefusal('imp', formatAskedImp(ask, found));
    },
    findImp: readAvailable,
    withImp: async <T>(
      ask: CallAsk,
      action: (imp: HeldRecord) => Promise<T>,
      options: WithImpOptions = {},
    ) => {
      turns.requireOutsideTransaction();

      const found = await readImp(ask);

      if (isRefused(found)) {
        return found;
      }

      const takeTurn = (id: string, task: () => Promise<T | Refused>) =>
        options.removal === 'ordinary'
          ? withRemovalTurns(id, task, options.signal)
          : turns.withImp(id, task, { signal: options.signal });

      const guest = options.startsGuest === true ? ask : undefined;

      // work that parked while the action ran is the answer that its caller can act on
      const requireUnparked = (id: string) => {
        if (options.removal !== 'ordinary' && options.isSettings !== true) {
          requireAvailable(id);
        }
      };

      return takeTurn(found.id, async () => {
        const imp = await readUnderTurn(found.id, options, false, guest);

        if (imp === undefined) {
          return buildNotFoundRefusal('imp', formatAskedImp(ask, found));
        }

        if (isRefused(imp)) {
          return imp;
        }

        // The turn's check of the caller: after the wait for the turn, and after the fresh read with
        // its repair, which is impd's own and runs whole either way.
        const denied = await checkAskAllowed(context, ask, imp);

        if (denied !== null) {
          return denied;
        }

        const ended = await toSettledResult(
          withRefusalAnswer(() => runAbout(imp, action, options.token)),
        );

        if (ended.status === 'rejected') {
          requireUnparked(imp.id);
          throw ended.reason;
        }

        if (isRefused(ended.value)) {
          requireUnparked(imp.id);
        }

        return ended.value;
      });
    },
    withImpId: (id, action, options = {}) => withImpId(id, action, options),
    withMatchTurn: (id, action) => withImpId(id, action, {}, true),
    withNewImp: (id, insert, action, token) =>
      turns.withImp(id, async () => {
        requireAvailable(id);

        const imp = await insert();

        return isRefused(imp) ? imp : runAbout(imp, action, token);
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

function checkVisibleGuest(ask: Readonly<CallAsk>, imp: Readonly<ImpRecord>): Refused | null {
  return ask.by !== 'impd' && imp.claim?.isHidden === true
    ? buildNotFoundRefusal('imp', formatAskedImp(ask, imp))
    : null;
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
