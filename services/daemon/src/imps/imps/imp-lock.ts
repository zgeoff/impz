import { formatImpRef } from '@impz/api';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import { formatImpTarget, readImpByTarget } from '../../platform/db/read-imp-by-target';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import { requireApprovedPlacement } from '../../platform/db/require-approved-placement';
import { requireLiveCredential } from '../../platform/db/require-live-credential';
import type { LiveCredential } from '../../platform/db/types';
import {
  buildMovingError,
  buildNotFoundError,
  buildParkedError,
  isMovingError,
  isParkedError,
} from '../../platform/errors/build-not-found-error';
import { buildKeyedMutex } from '../../platform/process/keyed-mutex';
import type { TryResult } from '../../platform/process/keyed-mutex';
import { withImpLogContext } from '../../platform/process/with-imp-log-context';
import { checkLiveness } from './check-liveness';
import type { ImpClock, ImpDisk, ImpHost, ImpMemory, ImpVms } from './imp-context';
import { readOpenRestore } from './read-open-restore';

const LOCKED = Symbol('locked');
const REFUSED: unique symbol = Symbol('refused');

interface LockHold {
  readonly impId: string;
}

const endedHolds = new WeakSet<LockHold>();

export type LockedImp = ImpRecord & { readonly [LOCKED]: LockHold };

interface WithImpOptions {
  readonly isMove?: boolean;

  // whether the action may take an imp whose restore is not settled
  readonly isParkedAllowed?: boolean;
}

export interface ImpLock {
  readonly findImp: (target: ImpTarget) => Promise<ImpRecord>;

  // `live` is the caller as the lock's credential check read it, for an action that decides again;
  // undefined when the target names no caller
  readonly withImp: <T>(
    target: ImpTarget,
    action: (imp: LockedImp, live: LiveCredential | undefined) => Promise<T>,
    options?: WithImpOptions,
  ) => Promise<T>;

  readonly withImpId: <T>(
    id: string,
    action: (imp: LockedImp | undefined) => Promise<T>,
    options?: WithImpOptions,
  ) => Promise<T>;

  // `insert` checks the caller's credential first in the transaction that writes the imp
  readonly withNewImp: <T>(
    id: string,
    insert: () => Promise<ImpRecord>,
    action: (imp: LockedImp) => Promise<T>,
  ) => Promise<T>;

  readonly tryWithImpId: <T>(
    id: string,
    action: (imp: LockedImp | undefined) => Promise<T>,
    options?: WithImpOptions,
  ) => Promise<TryResult<T>>;

  readonly isLocked: (id: string) => boolean;

  readonly countQueued: (id: string) => number;

  readonly waitForAll: () => Promise<void>;
}

export function isLockedImp(imp: ImpRecord & { readonly [LOCKED]?: LockHold }): imp is LockedImp {
  const hold = imp[LOCKED];

  return hold !== undefined && !endedHolds.has(hold);
}

export function toLockedImp(held: LockedImp, next: ImpRecord): LockedImp {
  if (next.id !== held.id) {
    throw new Error(`imp ${next.id} is not the locked imp ${held.id}`);
  }

  return { ...next, [LOCKED]: held[LOCKED] };
}

export function createImpLock(context: ImpHost & ImpClock & ImpVms & ImpMemory & ImpDisk): ImpLock {
  const mutex = buildKeyedMutex();
  const runJoined = <T>(task: () => Promise<T>) => context.storageGate.join(task);

  const readLocked = async (
    id: string,
    options: WithImpOptions,
  ): Promise<LockedImp | undefined> => {
    const imp = await readImpById(context.db, id);

    if (imp === undefined) {
      return undefined;
    }

    const parked =
      options.isParkedAllowed === true ? undefined : await readOpenRestore(context.db, id);

    if (parked !== undefined) {
      throw buildParkedError(formatImpRef(imp));
    }

    const live = await checkLiveness(context, imp, true);

    if (live.moveState !== null && options.isMove !== true) {
      throw buildMovingError(formatImpRef(live));
    }

    return { ...live, [LOCKED]: { impId: id } };
  };

  const readImp = async (target: ImpTarget): Promise<ImpRecord> => {
    const imp = await readImpByTarget(context.db, target);

    if (imp === undefined) {
      throw buildNotFoundError('imp', formatImpTarget(target));
    }

    return checkLiveness(context, imp, !mutex.isLocked(imp.id));
  };

  return {
    findImp: readImp,
    withImp: async (target, action, options = {}) => {
      const found = await readImp(target);

      return mutex.runExclusive(found.id, () =>
        runJoined(async () => {
          const imp = await readLocked(found.id, options);

          if (imp === undefined) {
            throw buildNotFoundError('imp', formatImpTarget(target));
          }

          // The call's one credential check: after the waits for the lock and the storage gate, and
          // after the locked read with its repair, which is impd's own and runs whole either way.
          const live =
            target.caller === undefined
              ? undefined
              : await requireLiveCredential(context.db, target.caller, context.now());

          // the imp may have moved, or been relabelled, while this call waited
          if (target.approved !== undefined) {
            requireApprovedPlacement(imp, target.approved);
          }

          return runAbout(imp, (locked) => action(locked, live));
        }),
      );
    },
    withImpId: (id, action, options = {}) =>
      mutex.runExclusive(id, () =>
        runJoined(async () => {
          const imp = await readLocked(id, options);

          return runAbout(imp, action);
        }),
      ),
    withNewImp: (id, insert, action) =>
      mutex.runExclusive(id, () =>
        runJoined(async () => {
          const imp = await insert();

          return runAbout({ ...imp, [LOCKED]: { impId: imp.id } }, action);
        }),
      ),

    tryWithImpId: async (id, action, options = {}) => {
      const result = await mutex.tryRunExclusive(id, () =>
        runJoined(async () => {
          const imp = await readLocked(id, options).catch((error: unknown): typeof REFUSED => {
            if (isMovingError(error) || isParkedError(error)) {
              return REFUSED;
            }

            throw error;
          });

          return imp === REFUSED ? REFUSED : runAbout(imp, action);
        }),
      );

      if (!result.ran) {
        return result;
      }

      return result.value === REFUSED ? { ran: false } : { ran: true, value: result.value };
    },
    isLocked: (id) => mutex.isLocked(id),
    countQueued: (id) => mutex.countQueued(id),
    waitForAll: () => mutex.waitForAll(),
  };
}

async function runAbout<I extends LockedImp | undefined, T>(
  imp: I,
  action: (imp: I) => Promise<T>,
): Promise<T> {
  if (imp === undefined) {
    return action(imp);
  }

  try {
    return await withImpLogContext(imp.name, () => action(imp));
  } finally {
    endedHolds.add(imp[LOCKED]);
  }
}
