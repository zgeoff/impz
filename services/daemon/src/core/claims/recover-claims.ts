import { getErrorMessage } from '@impz/shared';
import type { BackgroundWork, Clock } from '@zgeoff/std';
import { listImps } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readStoredClaimKey } from '../../platform/db/to-imp-claim';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { readCoreImps } from '../write-imp/read-core-imp';
import type { Activity } from '../write-imp/read-core-imp';
import type { createClaims } from './create-claims';

interface RecoveryOptions {
  readonly clock: Pick<Clock, 'schedule'>;
  readonly stopping: AbortSignal;
  readonly background: Pick<BackgroundWork, 'run'>;
  readonly readBusy: () => Promise<ReadonlySet<string>>;
}

const WAIT_MS = 30_000;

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

  const runRecovery = async (recovery: (typeof recoveries)[number]) => {
    if (options.stopping.aborted) {
      return;
    }

    try {
      const [imp] = await readCoreImps(db, [recovery.id], activity);

      const current = readStoredClaimKey(imp?.claim);

      if (
        !options.stopping.aborted &&
        imp !== undefined &&
        current?.feature === recovery.owner.feature &&
        current.key === recovery.owner.key
      ) {
        await recovery.recover(imp, current.key);
      }
    } catch (error) {
      log.warning('imp {id} claim recovery for {feature} failed: {error}', {
        id: recovery.id,
        feature: recovery.owner.feature,
        error: getErrorMessage(error),
      });
    }
  };

  const busy = await options.readBusy();

  const waiting = recoveries.filter((recovery) => busy.has(recovery.id));
  const ready = recoveries.filter((recovery) => !busy.has(recovery.id));

  const runReady = async () => {
    for (const recovery of ready) {
      await runRecovery(recovery);
    }
  };

  const settled = Promise.withResolvers<void>();
  const cancel = options.clock.schedule(settled.resolve, WAIT_MS);
  const onStop = () => settled.resolve();

  options.stopping.addEventListener('abort', onStop, { once: true });

  const finished = runReady();

  options.background.run('startup imp claim recovery', () => finished);

  if (waiting.length > 0) {
    options.background.run('deferred imp claim recovery', async () => {
      await finished;

      const pending = new Set(waiting);

      while (pending.size > 0 && !options.stopping.aborted) {
        const attempt = new AbortController();

        const changed = db.log.changes.next(AbortSignal.any([attempt.signal, options.stopping]));

        try {
          const current = await options.readBusy();

          for (const recovery of pending) {
            if (current.has(recovery.id)) {
              continue;
            }

            pending.delete(recovery);

            await runRecovery(recovery);
          }

          if (pending.size > 0) {
            await changed;
          }
        } finally {
          attempt.abort();
        }
      }
    });
  }

  try {
    await Promise.race([finished, settled.promise]);
  } finally {
    cancel();

    options.stopping.removeEventListener('abort', onStop);
  }
}
