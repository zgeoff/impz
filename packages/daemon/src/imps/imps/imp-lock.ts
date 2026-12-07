import { formatImpRef } from '@impz/api';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import { formatImpTarget, readImpByTarget } from '../../platform/db/read-imp-by-target';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import { requireLiveCaller } from '../../platform/db/require-live-caller';
import {
  buildMovingError,
  buildNotFoundError,
  isMovingError,
} from '../../platform/errors/build-not-found-error';
import type { Principal } from '../../platform/principal/types';
import { buildKeyedMutex } from '../../platform/process/keyed-mutex';
import type { TryResult } from '../../platform/process/keyed-mutex';
import { withImpLogContext } from '../../platform/process/with-imp-log-context';
import { checkLiveness } from './check-liveness';
import type { ImpClock, ImpDisk, ImpHost, ImpMemory, ImpVms } from './imp-context';

const LOCKED = Symbol('locked');
const MOVING: unique symbol = Symbol('moving');

interface LockHold {
  readonly impId: string;
}

const endedHolds = new WeakSet<LockHold>();

export type LockedImp = ImpRecord & { readonly [LOCKED]: LockHold };

interface WithImpOptions {
  readonly isMove?: boolean;
}

export interface ImpLock {
  readonly findImp: (target: ImpTarget) => Promise<ImpRecord>;

  readonly withImp: <T>(
    target: ImpTarget,
    action: (imp: LockedImp) => Promise<T>,
    options?: WithImpOptions,
  ) => Promise<T>;

  readonly withImpId: <T>(
    id: string,
    action: (imp: LockedImp | undefined) => Promise<T>,
    options?: WithImpOptions,
  ) => Promise<T>;

  // `caller` is checked once the lock is held, before `insert` writes the imp
  readonly withNewImp: <T>(
    id: string,
    insert: () => Promise<ImpRecord>,
    action: (imp: LockedImp) => Promise<T>,
    caller?: Readonly<Principal>,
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

  // a call that carries its caller fails here when its credential went while it waited: with the
  // lock held before the locked read, and again inside a repair before the repair's first effect
  const requireLiveCallerNow = (caller: Readonly<Principal> | undefined): Promise<void> =>
    requireLiveCaller(context.db, caller, context.now());

  const readLocked = async (
    id: string,
    options: WithImpOptions,
    caller?: Readonly<Principal>,
  ): Promise<LockedImp | undefined> => {
    const imp = await readImpById(context.db, id);

    if (imp === undefined) {
      return undefined;
    }

    const live = await checkLiveness(context, imp, true, () => requireLiveCallerNow(caller));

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

    return checkLiveness(context, imp, !mutex.isLocked(imp.id), () =>
      requireLiveCallerNow(target.caller),
    );
  };

  return {
    findImp: readImp,
    withImp: async (target, action, options = {}) => {
      // the read below repairs a lost VM or snapshot when no call holds the lock, so a credential
      // that is already gone fails before it; the check under the lock catches one that goes later
      await requireLiveCallerNow(target.caller);

      const found = await readImp(target);

      return mutex.runExclusive(found.id, () =>
        runJoined(async () => {
          await requireLiveCallerNow(target.caller);

          const imp = await readLocked(found.id, options, target.caller);

          if (imp === undefined) {
            throw buildNotFoundError('imp', formatImpTarget(target));
          }

          return runAbout(imp, action);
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
    withNewImp: (id, insert, action, caller) =>
      mutex.runExclusive(id, () =>
        runJoined(async () => {
          await requireLiveCallerNow(caller);

          const imp = await insert();

          return runAbout({ ...imp, [LOCKED]: { impId: imp.id } }, action);
        }),
      ),

    tryWithImpId: async (id, action, options = {}) => {
      const result = await mutex.tryRunExclusive(id, () =>
        runJoined(async () => {
          const imp = await readLocked(id, options).catch((error: unknown): typeof MOVING => {
            if (isMovingError(error)) {
              return MOVING;
            }

            throw error;
          });

          return imp === MOVING ? MOVING : runAbout(imp, action);
        }),
      );

      if (!result.ran) {
        return result;
      }

      return result.value === MOVING ? { ran: false } : { ran: true, value: result.value };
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
