import { toSettledResult, toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import type { ArtifactRow } from '../../platform/db/artifact-row';
import { buildRefused, isRefused } from '../tables/refused';
import type { FilesID } from '../tables/types';
import { createFileArrivals } from './create-file-arrivals';
import { createFiles as createFileHolds } from './create-files';
import { createOpenHolds } from './create-open-holds';
import { createSavedFileProofs } from './create-saved-file-proofs';
import { readFileMetadata } from './read-file-metadata';
import { readReadyFile } from './read-ready-file';
import { readSavedFiles } from './read-saved-files';
import type { FilePaths, Files, Holder, Holds } from './types';

type SavedFilesDeps = Omit<
  Parameters<typeof createFileArrivals>[0],
  'readDigest' | 'rememberDigest'
> &
  Pick<Files, 'readDiskUse'> & {
    readonly openHolds?: (feature: string) => Holds;
    readonly sweep: (
      request: Parameters<Files['sweep']>[0],
      reclaim: () => Promise<readonly string[]>,
    ) => ReturnType<Files['sweep']>;
  };

export function createSavedFiles(deps: Readonly<SavedFilesDeps>) {
  const transactions = deps.transactions;
  const storage = deps.storage;
  const holds = createFileHolds(transactions);
  const proofs = createSavedFileProofs(transactions, storage);

  const seal = async (ids: readonly FilesID[], signal: AbortSignal): Promise<void> => {
    await deps.seal(ids, signal);
    await proofs.seal(ids, signal);
  };

  const arrivals = createFileArrivals({
    ...deps,
    seal,
    readDigest: proofs.read,
    rememberDigest: proofs.remember,
  });

  const acquire = async (ids: readonly FilesID[]) => {
    const hold = { holder: toTagged<Holder>(`files-open:${Bun.randomUUIDv7()}`) };

    const opened = await transactions.transact(async (trx) => {
      const rows = new Map<FilesID, ArtifactRow>();

      for (const id of new Set(ids)) {
        const refused = await holds.holdFiles(trx, id, hold);

        if (refused !== null) {
          return refused;
        }

        const row = await readReadyFile(transactions.read(trx), id);

        if (row === undefined) {
          return buildRefused('FILES_MISSING', `Files ${id} are missing.`);
        }

        rows.set(id, row);
      }

      return rows;
    });

    if (isRefused(opened)) {
      throw new Error(opened.message);
    }

    return {
      rows: opened,
      close: async (id?: FilesID) => {
        await transactions.transact((trx) => holds.dropFiles(trx, hold, id));
      },
    };
  };

  const streams = storage.streams;

  const files: Files = {
    createFiles: arrivals.create,
    listFiles: (filter, trx) =>
      readSavedFiles(transactions.read(trx), storage, filter, proofs.read),
    holdFiles: holds.holdFiles,
    dropFiles: holds.dropFiles,
    openFiles: async (ids, folder) => {
      const fileHolds = await acquire(ids);

      const paths = new Map<FilesID, FilePaths>();
      const pending = new Map<FilesID, (() => Promise<void>) | undefined>();

      for (const id of fileHolds.rows.keys()) {
        pending.set(id, undefined);
      }

      let closing: Promise<void> | undefined;

      const closeBatch = async (): Promise<void> => {
        const failures: unknown[] = [];

        for (const [id, closePath] of pending) {
          const released = await toSettledResult(
            (async () => {
              await closePath?.();

              await fileHolds.close(id);
            })(),
          );

          if (released.status === 'rejected') {
            failures.push(released.reason);
          } else {
            pending.delete(id);
          }
        }

        if (failures.length === 1) {
          throw failures[0];
        }

        if (failures.length > 1) {
          throw new AggregateError(failures, 'Could not close saved files.');
        }
      };

      const close = async (): Promise<void> => {
        closing ??= closeBatch();

        try {
          await closing;
        } finally {
          closing = undefined;
        }
      };

      try {
        for (const [id, row] of fileHolds.rows) {
          const metadata = readFileMetadata(row.meta, row.origin_imp_id);

          const opened = await storage.open(
            {
              key: row.storage_key,
              hasMemory: metadata.memory !== null,
              systemDriveDigest: metadata.systemDriveDigest,
            },
            folder,
          );

          pending.set(id, opened.close);
          paths.set(id, opened.paths);
        }

        return { paths, close };
      } catch (error) {
        await close();

        throw error;
      }
    },
    sealFiles: async (ids, signal) => {
      signal.throwIfAborted();

      const opened = await acquire(ids);

      try {
        await seal(ids, signal);

        const saved = await Promise.all(ids.map((id) => files.listFiles({ id })));

        return saved.flat();
      } finally {
        await opened.close();
      }
    },
    withRoom: async (bytes, work) => {
      invariant(Number.isSafeInteger(bytes) && bytes >= 0, 'Invalid room in bytes.');

      try {
        return await deps.withGrowingRoom(async (grow) => {
          await deps.checkRoom(0);

          await grow(bytes, 0);

          return work();
        });
      } catch (error) {
        if (deps.isDiskFull(error)) {
          return buildRefused('DISK_FULL', 'Not enough disk room.');
        }

        throw error;
      }
    },
    streams:
      streams === null
        ? null
        : {
            form: streams.form,
            open: async (id) => {
              const opened = await acquire([id]);

              const row = opened.rows.get(id);

              try {
                if (row === undefined) {
                  throw new Error(`Files ${id} are missing.`);
                }

                const raw: unknown = JSON.parse(row.parts);
                const parts = z.array(z.string()).parse(raw);

                if (
                  parts.length !== 1 ||
                  (!parts.includes('disk') && !parts.includes('zfs-stream'))
                ) {
                  throw new Error(`Files ${id} do not have a native disk-only stream.`);
                }

                return await streams.open(row.storage_key, opened.close);
              } catch (error) {
                await opened.close();

                throw error;
              }
            },
          },
    sweep: (request) => deps.sweep(request, () => arrivals.reclaim(request.isDryRun)),
    readDiskUse: deps.readDiskUse,
  };

  return {
    files,
    openHolds: deps.openHolds ?? createOpenHolds(),
    recoverFileArrivals: async (keepsReadHolds = false) => {
      await arrivals.reclaim(false);

      await transactions.transact((trx) =>
        transactions.write(trx, async (active) => {
          active.markMutation();

          const arriving = active.db.selectFrom('artifact_arrivals').select('id');

          await active.db
            .deleteFrom('file_holds')
            .where('holder', 'like', 'files-arrival:%')
            .where((eb) =>
              eb(
                eb.fn('substr', ['holder', eb.val('files-arrival:'.length + 1)]),
                'not in',
                arriving,
              ),
            )
            .execute();

          if (!keepsReadHolds) {
            await active.db
              .deleteFrom('file_holds')
              .where('holder', 'like', 'files-open:%')
              .execute();
          }
        }),
      );
    },
  };
}
