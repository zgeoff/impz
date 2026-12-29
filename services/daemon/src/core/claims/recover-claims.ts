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

  const ids = rows.filter((row) => row.claim !== undefined).map((row) => row.id);

  const imps = await readCoreImps(db, ids, activity);

  const byID = new Map(imps.map((imp) => [String(imp.id), imp]));

  const recoveries = ids.flatMap((id) => {
    const imp = byID.get(id);
    const owner = readStoredClaimKey(imp?.claim);

    if (imp === undefined || owner === null) {
      return [];
    }

    const recover = registry.readRecovery(owner.feature);

    if (recover === undefined) {
      log.warning('imp {id} has no recovery registered for {feature}', {
        id,
        feature: owner.feature,
      });

      return [];
    }

    return [{ id, imp, owner, recover }];
  });

  if (recoveries.length === 0 || options.stopping.aborted) {
    return;
  }

  const runRecovery = async (
    recovery: (typeof recoveries)[number],
    imp: (typeof recoveries)[number]['imp'],
  ) => {
    if (options.stopping.aborted) {
      return;
    }

    try {
      await recovery.recover(imp, recovery.owner.key);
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

  if (waiting.length > 0) {
    options.background.run('deferred imp claim recovery', async () => {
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

            const [imp] = await readCoreImps(db, [recovery.id], activity);

            const owner = readStoredClaimKey(imp?.claim);

            if (
              imp !== undefined &&
              owner?.feature === recovery.owner.feature &&
              owner.key === recovery.owner.key
            ) {
              options.background.run('imp claim recovery', () => runRecovery(recovery, imp));
            }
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

  const settled = Promise.withResolvers<void>();
  const cancel = options.clock.schedule(settled.resolve, WAIT_MS);
  const onStop = () => settled.resolve();

  options.stopping.addEventListener('abort', onStop, { once: true });

  try {
    const ready = recoveries.filter((recovery) => !busy.has(recovery.id));
    const finished = Promise.all(ready.map((recovery) => runRecovery(recovery, recovery.imp)));

    options.background.run('startup imp claim recovery', () => finished);

    await Promise.race([finished, settled.promise]);
  } finally {
    cancel();

    options.stopping.removeEventListener('abort', onStop);
  }
}
