import type { ImpDatabase } from '../../../platform/db/open-database';
import type { ArtifactSealer } from './create-artifact-sealer';
import { pickSealWait } from './pick-seal-wait';
import { toArtifact } from './to-artifact';
import type { Artifact } from './types';

interface WaitDeps {
  readonly db: ImpDatabase;
  readonly sealer: Pick<ArtifactSealer, 'demandSeals' | 'subscribe'>;
  readonly triggerSeal: () => void;
}

export async function waitForArtifactSeals(
  deps: Readonly<WaitDeps>,
  ids: readonly string[],
  signal: AbortSignal,
): Promise<Artifact[]> {
  signal.throwIfAborted();

  if (ids.length === 0) {
    return [];
  }

  // before the first read, so no attempt between the read and the wait goes unseen
  let next = Promise.withResolvers<void>();

  const wake = (): void => {
    next.resolve();
  };

  const unsubscribe = deps.sealer.subscribe(wake);

  signal.addEventListener('abort', wake, { once: true });

  try {
    await deps.sealer.demandSeals(ids);

    deps.triggerSeal();

    for (;;) {
      const rows = await deps.db
        .selectFrom('artifacts')
        .selectAll()
        .where('id', 'in', [...ids])
        .execute();

      // after the read, so an abort that lands during it never returns a result
      signal.throwIfAborted();

      const wait = pickSealWait(ids, rows);

      if (wait.kind === 'rejected') {
        throw new Error(wait.reason);
      }

      if (wait.kind === 'done') {
        return ids.flatMap((id) =>
          rows.filter((row) => row.id === id).map((row) => toArtifact(row)),
        );
      }

      await next.promise;

      next = Promise.withResolvers<void>();
    }
  } finally {
    unsubscribe();

    signal.removeEventListener('abort', wake);
  }
}
