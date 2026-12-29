import { defineReconciler } from '@impz/durable';
import type { ReconcilerDefinition } from '@impz/durable';
import { getErrorMessage } from '@impz/shared';
import invariant from 'tiny-invariant';
import type { ArtifactRow } from '../../../platform/db/artifact-row';
import type { ImpDatabase } from '../../../platform/db/open-database';
import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import type { CommandRunner } from '../../../platform/process/command-runner';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import type { StorageBackend } from '../storage-backend';
import { buildArtifactManifest } from './build-artifact-manifest';
import { buildPartDigests } from './build-part-digests';
import { buildSealRetryAtMs } from './build-seal-retry-at-ms';
import { pickNextSealId } from './pick-next-seal-id';
import { requireFileParts } from './require-file-parts';
import { runPartHashes } from './run-part-hashes';
import type { RunPartHashes } from './run-part-hashes';
import { toArtifact } from './to-artifact';

const SEAL_INTERVAL_MS = 5000;

export interface ArtifactSealerDeps {
  readonly db: ImpDatabase;
  readonly storage: Pick<StorageBackend, 'openPart'>;
  readonly now: () => number;
  readonly hashParts?: RunPartHashes;
  readonly run: CommandRunner;
}

export interface ArtifactSealer {
  readonly reconciler: ReconcilerDefinition<ImpTransaction>;

  // lets the seal pick up artifacts that it skipped until something waited for their digest, and
  // the parents whose digests theirs name
  readonly demandSeals: (ids: readonly string[]) => Promise<void>;

  // calls back after each seal attempt and each pass, whatever its outcome; returns the way to stop
  readonly subscribe: (listener: () => void) => () => void;
}

// Holds neither the storage gate nor an imp's lock: the files of a `ready` artifact never change,
// and the hash runs in a child at idle priority.
export function createArtifactSealer(deps: Readonly<ArtifactSealerDeps>): ArtifactSealer {
  const logger = getImpdLogger('artifact');
  const hashParts = deps.hashParts ?? ((paths, signal) => runPartHashes(paths, signal, deps.run));

  const listeners = new Set<() => void>();

  const readRow = (id: string): Promise<ArtifactRow | undefined> =>
    deps.db.selectFrom('artifacts').selectAll().where('id', '=', id).executeTakeFirst();

  const readNextRow = async (): Promise<ArtifactRow | undefined> => {
    const candidates = await deps.db
      .selectFrom('artifacts')
      .select(['id', 'parent_id', 'state', 'seal_deferred', 'seal_retry_at'])
      .where('digest', 'is', null)
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .execute();

    const id = pickNextSealId(candidates, deps.now());

    return id === undefined ? undefined : readRow(id);
  };

  const readParentDigest = async (
    row: Readonly<ArtifactRow>,
    signal: AbortSignal,
  ): Promise<string | null> => {
    if (row.parent_id === null) {
      return null;
    }

    const parent = await readRow(row.parent_id);

    if (parent === undefined) {
      throw new Error(`parent ${row.parent_id} has no row`);
    }

    if (parent.digest !== null) {
      return parent.digest;
    }

    // the child's digest names the parent's, so the parent seals first. The next row that the
    // reconciler picks has no ancestor that is deferred or in backoff, so a parent here is due too.
    const sealed = await attempt(parent, signal);

    if (sealed === null) {
      throw new Error(`parent ${row.parent_id} is not sealed`);
    }

    return sealed;
  };

  // null when the row went away, or its seal failed
  const attempt = async (
    row: Readonly<ArtifactRow>,
    signal: AbortSignal,
  ): Promise<string | null> => {
    const startedAtMs = performance.now();

    try {
      const parentDigest = await readParentDigest(row, signal);

      const artifact = toArtifact(row);

      const paths = await Promise.all(
        requireFileParts(artifact.id, artifact.parts).map((part) =>
          deps.storage.openPart(artifact.storageKey, part),
        ),
      );

      const hashes = await hashParts(paths, signal);

      const built = buildArtifactManifest({
        kind: artifact.kind,
        parts: artifact.parts.map((part, index) => {
          const hash = hashes[index];

          invariant(hash !== undefined, `the hash of part ${part} is missing`);

          return { part, ...hash };
        }),
        parentDigest,
        meta: artifact.meta,
      });

      // a row that turned `removing` mid-seal keeps no digest
      const written = await deps.db
        .updateTable('artifacts')
        .set({
          digest: built.digest,
          part_digests: buildPartDigests(artifact.parts, hashes, built.configDigest),
          seal_error: null,
          seal_failures: 0,
          seal_retry_at: null,
        })
        .where('id', '=', row.id)
        .where('state', '=', 'ready')
        .where('digest', 'is', null)
        .executeTakeFirst();

      if (Number(written.numUpdatedRows) === 0) {
        logger.info('artifact {artifactId} went away mid-seal, so it has no digest', {
          artifactId: row.id,
        });

        return null;
      }

      logger.info('sealed artifact {artifactId}: {bytes} bytes in {durationMs} ms', {
        artifactId: row.id,
        bytes: hashes.reduce((total, hash) => total + hash.sizeBytes, 0),
        durationMs: Math.round(performance.now() - startedAtMs),
      });

      return built.digest;
    } catch (error) {
      // an abort ends the pass, and the row stays due: it did not fail
      if (signal.aborted) {
        return null;
      }

      await writeFailure(row, getErrorMessage(error));

      return null;
    } finally {
      notifyListeners();
    }
  };

  const notifyListeners = (): void => {
    for (const listener of listeners) {
      listener();
    }
  };

  const writeFailure = async (row: Readonly<ArtifactRow>, message: string): Promise<void> => {
    const failures = row.seal_failures + 1;

    logger.warning('the seal of artifact {artifactId} failed {failures} time(s): {error}', {
      artifactId: row.id,
      failures,
      error: message,
    });

    await deps.db
      .updateTable('artifacts')
      .set({
        seal_error: message,
        seal_failures: failures,
        seal_retry_at: buildSealRetryAtMs(failures, deps.now()),
      })
      .where('id', '=', row.id)
      .where('state', '=', 'ready')
      .execute();
  };

  const reconciler = defineReconciler<ImpTransaction>({
    name: 'artifact-seal',
    intervalMs: SEAL_INTERVAL_MS,
    reconcile: async (ctx) => {
      let sealed = 0;
      let failed = 0;

      try {
        // one seal at a time: the next row waits for this one's hash
        while (!ctx.signal.aborted) {
          const row = await readNextRow();

          if (row === undefined) {
            break;
          }

          const digest = await attempt(row, ctx.signal);

          if (ctx.signal.aborted) {
            break;
          }

          if (digest === null) {
            failed += 1;
          } else {
            sealed += 1;
          }
        }
      } finally {
        // a waiter re-reads its rows after each pass, so it sees a row that retention removed
        notifyListeners();
      }

      return {
        outcome: sealed + failed > 0 ? 'changed' : 'unchanged',
        summary: `sealed ${String(sealed)} and failed ${String(failed)} artifact(s)`,
      };
    },
  });

  return {
    reconciler,

    demandSeals: async (ids) => {
      if (ids.length === 0) {
        return;
      }

      const demanded = new Set<string>();

      let pending = [...ids];

      while (pending.length > 0) {
        await deps.db
          .updateTable('artifacts')
          .set((eb) => ({
            seal_deferred: 0,
            seal_retry_at: eb
              .case()
              .when('seal_failures', '=', 0)
              .then(null)
              .else(eb.ref('seal_retry_at'))
              .end(),
          }))
          .where('id', 'in', pending)
          .execute();

        for (const id of pending) {
          demanded.add(id);
        }

        const rows = await deps.db
          .selectFrom('artifacts')
          .select('parent_id')
          .where('id', 'in', pending)
          .execute();

        pending = rows.flatMap((row) =>
          row.parent_id === null || demanded.has(row.parent_id) ? [] : [row.parent_id],
        );
      }
    },

    subscribe: (listener) => {
      listeners.add(listener);

      return () => {
        listeners.delete(listener);
      };
    },
  };
}
