import { createChangeSignal } from '@impz/durable';
import { getErrorMessage } from '@impz/shared';
import type { BackgroundWork, Clock } from '@zgeoff/std';
import { listImps } from '../../platform/db/list-imps';
import type { ImpDatabase, ImpQueries } from '../../platform/db/open-database';
import { readStoredClaimKey } from '../../platform/db/to-imp-claim';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { readImpSnapshot } from '../write-imp/read-core-imp';
import type { Activity } from '../write-imp/read-core-imp';
import type { createClaims } from './create-claims';

interface RecoveryOptions {
  readonly clock: Pick<Clock, 'schedule'>;
  readonly stopping: AbortSignal;
  readonly background: Pick<BackgroundWork, 'run'>;
  readonly readBusy: (db: ImpQueries) => Promise<ReadonlySet<string>>;
}

const WAIT_MS = 30_000;
const BUSY = Symbol('claim recovery is waiting for work');

export async function recoverClaims(
  db: ImpDatabase,
  activity: Activity,
  registry: Pick<ReturnType<typeof createClaims>, 'readRecovery'>,
  options: RecoveryOptions,
): Promise<void> {
  const log = getImpdLogger('imps');

  const rows = await listImps(db);

  const recoveries = rows
    .flatMap((row) => {
      const id = row.id;
      const owner = readStoredClaimKey(row.claim);

      if (owner === null) {
        return [];
      }

      const registered = registry.readRecovery(owner.feature);

      if (registered === undefined) {
        log.warning('imp {id} has no recovery registered for {feature}', {
          id,
          feature: owner.feature,
        });

        return [];
      }

      return [{ id, owner, ...registered }];
    })
    .toSorted((left, right) => left.order - right.order);

  if (recoveries.length === 0 || options.stopping.aborted) {
    return;
  }

  const tryStartRecovery = async (recovery: (typeof recoveries)[number]) => {
    if (options.stopping.aborted) {
      return null;
    }

    const logFailure = (error: unknown) => {
      log.warning('imp {id} claim recovery for {feature} failed: {error}', {
        id: recovery.id,
        feature: recovery.owner.feature,
        error: getErrorMessage(error),
      });
    };

    try {
      return await db.transaction().execute(async (trx) => {
        const busy = await options.readBusy(trx);

        if (busy.has(recovery.id)) {
          return BUSY;
        }

        const snapshot = await readImpSnapshot(trx, recovery.id, activity);

        const current = snapshot?.claimKey;

        if (
          options.stopping.aborted ||
          snapshot === null ||
          current?.feature !== recovery.owner.feature ||
          current.key !== recovery.owner.key
        ) {
          return null;
        }

        const run = async () => {
          try {
            await recovery.recover(snapshot.imp, current.key);
          } catch (error) {
            logFailure(error);
          }
        };

        // The callback can need this connection for its own work. Release it before awaiting.
        return { finished: run() };
      });
    } catch (error) {
      logFailure(error);

      return null;
    }
  };

  const busy = await options.readBusy(db);

  const ready = new Set(recoveries.filter((recovery) => !busy.has(recovery.id)));
  const waiting = new Set(recoveries.filter((recovery) => busy.has(recovery.id)));

  const pendingChanges = createChangeSignal();
  let scanningReady = true;
  const hasPending = () => scanningReady || waiting.size > 0;

  const runReady = async () => {
    try {
      for (const recovery of ready) {
        if (options.stopping.aborted) {
          return;
        }

        ready.delete(recovery);

        const started = await tryStartRecovery(recovery);

        if (started === BUSY) {
          waiting.add(recovery);
          pendingChanges.notify();
        } else {
          await started?.finished;
        }
      }
    } finally {
      scanningReady = false;

      pendingChanges.notify();
    }
  };

  const runDeferred = async () => {
    while (hasPending() && !options.stopping.aborted) {
      if (ready.size === 0 && waiting.size === 0) {
        await pendingChanges.next(options.stopping);

        continue;
      }

      const attempt = new AbortController();

      const signal = AbortSignal.any([attempt.signal, options.stopping]);
      const changed = Promise.race([db.log.changes.next(signal), pendingChanges.next(signal)]);

      try {
        const current = await options.readBusy(db);

        for (const recovery of ready) {
          if (current.has(recovery.id)) {
            ready.delete(recovery);
            waiting.add(recovery);
          }
        }

        for (const recovery of waiting) {
          if (current.has(recovery.id)) {
            continue;
          }

          const started = await tryStartRecovery(recovery);

          if (started === BUSY) {
            continue;
          }

          waiting.delete(recovery);

          if (started !== null) {
            options.background.run('imp claim recovery', () => started.finished);
          }
        }

        if (hasPending()) {
          await changed;
        }
      } finally {
        attempt.abort();
      }
    }
  };

  const settled = Promise.withResolvers<void>();
  const cancel = options.clock.schedule(settled.resolve, WAIT_MS);

  const onStop = () => {
    settled.resolve();
  };

  options.stopping.addEventListener('abort', onStop, { once: true });

  const finished = runReady();

  options.background.run('startup imp claim recovery', () => finished);
  options.background.run('deferred imp claim recovery', runDeferred);

  try {
    await Promise.race([finished, settled.promise]);
  } finally {
    cancel();

    options.stopping.removeEventListener('abort', onStop);
  }
}
