import { ImpIDSchema } from '@impz/api';
import { toSettledResult, toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { buildArrivalKeys, isArrivalKeyPair } from '../../platform/build-arrival-keys';
import type { ArtifactRow } from '../../platform/db/artifact-row';
import type { ArtifactArrivals } from '../../platform/db/db';
import type { ImpQueries } from '../../platform/db/open-database';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { buildKeyedMutex } from '../../platform/process/keyed-mutex';
import { SavedMemoryNotesSchema } from '../../platform/saved-memory-notes-schema';
import type { Transactions } from '../tables/create-transactions';
import { buildRefused, isRefused } from '../tables/refused';
import type { FilesID } from '../tables/types';
import { createFiles as createFileHolds } from './create-files';
import { buildFileMetadata } from './read-file-metadata';
import { readReadyFile } from './read-ready-file';
import { readSavedFiles } from './read-saved-files';
import type { FileStorage, Files, Hold, Holder } from './types';

interface ArrivalDeps {
  readonly transactions: Transactions;
  readonly storage: FileStorage;
  readonly now: () => number;
  readonly gate: { readonly join: <T>(work: () => Promise<T>) => Promise<T> };
  readonly withGrowingRoom: <T>(
    work: (grow: (totalBytes: number, writtenBytes: number) => Promise<void>) => Promise<T>,
  ) => Promise<T>;
  readonly checkRoom: (bytes: number) => Promise<void>;
  readonly isDiskFull: (error: unknown) => boolean;
  readonly seal: (ids: readonly FilesID[], signal: AbortSignal) => Promise<void>;
  readonly readDigest: (row: Readonly<ArtifactRow>) => string | null;
  readonly rememberDigest: (key: string, storedDigest: string | null, digest: string) => void;
  readonly probeWorkArrival?: (
    db: ImpQueries,
    arrival: Readonly<ArtifactArrivals>,
  ) => Promise<boolean>;
}

export function createFileArrivals(deps: Readonly<ArrivalDeps>) {
  const transactions = deps.transactions;
  const storage = deps.storage;
  const holds = createFileHolds(transactions);
  const ids = buildKeyedMutex();

  const readCreated = async (id: FilesID) => {
    const [files] = await readSavedFiles(transactions.read(), storage, { id }, deps.readDigest);

    invariant(files, `File ${id} was published without a disk.`);

    return files;
  };

  const removeArrival = async (arrival: Readonly<ArtifactArrivals>): Promise<boolean> => {
    invariant(
      isArrivalKeyPair(arrival.stage_key, arrival.storage_key),
      `Arrival ${arrival.id} does not own its storage keys.`,
    );

    const removed = await transactions.transact((trx) =>
      transactions.write(trx, async (active) => {
        const isOwned = await deps.probeWorkArrival?.(active.db, arrival);

        if (isOwned === true) {
          return false;
        }

        const saved = await active.db
          .selectFrom('artifacts')
          .select('id')
          .where('storage_key', '=', arrival.storage_key)
          .executeTakeFirst();

        await storage.remove(arrival.stage_key);

        if (saved === undefined) {
          await storage.remove(arrival.storage_key);
        }

        active.markMutation();

        await active.db
          .deleteFrom('artifact_arrivals')
          .where('id', '=', arrival.id)
          .where('stage_key', '=', arrival.stage_key)
          .execute();

        await active.db
          .deleteFrom('file_holds')
          .where('holder', '=', buildArrivalHold(arrival.id).holder)
          .execute();

        return true;
      }),
    );

    return removed === true;
  };

  const create: Files['createFiles'] = (request, write, also) => {
    invariant(
      Number.isSafeInteger(request.roomBytes) && request.roomBytes >= 0,
      'Invalid room in bytes.',
    );

    const id = request.id ?? toTagged<FilesID>(`f-${Bun.randomUUIDv7()}`);

    return ids.runExclusive(id, () =>
      deps.gate.join(async () => {
        const notes =
          request.memory === undefined ? null : SavedMemoryNotesSchema.safeParse(request.memory);

        if (notes?.success === false) {
          return buildRefused('NOTES_UNREADABLE', `The memory notes of ${id} are unreadable.`);
        }

        const existing = await readReadyFile(transactions.read(), id);

        if (existing !== undefined) {
          const temporary =
            request.digest !== undefined && deps.readDigest(existing) === null
              ? buildArrivalHold(id)
              : null;

          if (temporary !== null) {
            const held = await transactions.transact((trx) => holds.holdFiles(trx, id, temporary));

            if (held !== null) {
              return held;
            }
          }

          try {
            if (temporary !== null) {
              await deps.seal([id], new AbortController().signal);
            }

            const held = await transactions.transact(async (trx) => {
              const current = await readReadyFile(transactions.read(trx), id);

              if (
                current !== undefined &&
                request.digest !== undefined &&
                deps.readDigest(current) !== request.digest
              ) {
                return buildRefused('FILES_DIFFER', `File ${id} has a different digest.`);
              }

              const refused = await also?.(trx);

              return refused ?? holds.holdFiles(trx, id, request.hold);
            });

            return await (held ?? readCreated(id));
          } finally {
            if (temporary !== null) {
              await transactions.transact((trx) => holds.dropFiles(trx, temporary));
            }
          }
        }

        if (!isNewFilesID(id)) {
          return buildRefused('FILES_DIFFER', `File ${id} cannot name a new disk.`);
        }

        const interrupted = await transactions
          .read()
          .selectFrom('artifact_arrivals')
          .selectAll()
          .where('id', '=', id)
          .executeTakeFirst();

        if (interrupted !== undefined) {
          const removed = await removeArrival(interrupted);

          if (!removed) {
            return buildRefused('FILES_DIFFER', `A capture already owns the arrival for ${id}.`);
          }
        }

        const keys = buildArrivalKeys(Bun.randomUUIDv7());
        const arrival = { id, stage_key: keys.stage, storage_key: keys.final };
        const baseHold = buildArrivalHold(id);

        const reserved = await transactions.transact(async (trx) => {
          const db = transactions.read(trx);

          const taken = await db
            .selectFrom('artifacts')
            .select('state')
            .where('id', '=', id)
            .executeTakeFirst();

          if (taken !== undefined) {
            return buildRefused('FILES_REMOVING', `Files ${id} are being removed.`);
          }

          const isTaken = await storage.probeKey(arrival.storage_key);

          if (isTaken) {
            return buildRefused(
              'FILES_DIFFER',
              `Storage already contains unclaimed files at ${id}.`,
            );
          }

          if (request.base !== undefined) {
            const wanted = await holds.holdFiles(trx, request.base, baseHold);

            if (wanted !== null) {
              return wanted;
            }
          }

          return transactions.write(trx, async (active) => {
            active.markMutation();

            await active.db.insertInto('artifact_arrivals').values(arrival).execute();

            return null;
          });
        });

        if (reserved !== null) {
          return reserved;
        }

        let committed = false;

        try {
          const made = await deps.withGrowingRoom(async (grow) => {
            await deps.checkRoom(0);

            await grow(request.roomBytes, 0);

            if (request.base !== undefined && request.digest !== undefined) {
              await deps.seal([request.base], new AbortController().signal);
            }

            const base =
              request.base === undefined
                ? undefined
                : await readReadyFile(transactions.read(), request.base);

            const memory = notes?.data ?? null;
            const origin = ImpIDSchema.safeParse(request.origin);

            const identity =
              origin.success && request.wasPending !== undefined
                ? { origin: origin.data, wasPending: request.wasPending }
                : null;

            const meta = buildFileMetadata(memory, identity);

            const stage = await storage.stage(
              {
                id,
                finalKey: arrival.storage_key,
                key: arrival.stage_key,
                kind: request.kind,
                roomBytes: request.roomBytes,
                baseKey: base?.storage_key ?? null,
                parentDigest: base === undefined ? null : deps.readDigest(base),
                hasMemory: memory !== null,
                systemDriveDigest: memory?.systemDrive.replace(/^sha256:/v, '') ?? null,
                meta,
                seals: request.digest !== undefined,
              },
              write,
              (bytes, writtenBytes) => {
                invariant(Number.isSafeInteger(bytes) && bytes >= 0, 'Invalid room in bytes.');

                return grow(bytes, writtenBytes);
              },
            );

            if (request.digest !== undefined && request.digest !== stage.digest) {
              return buildRefused('FILES_DIFFER', `File ${id} has a different digest.`);
            }

            return transactions.transact(async (trx) => {
              const refusal = await also?.(trx);

              if (refusal !== null && refusal !== undefined) {
                return refusal;
              }

              const nowMs = deps.now();

              await transactions.write(trx, async (active) => {
                active.markMutation();

                await active.db
                  .insertInto('artifacts')
                  .values({
                    id,
                    kind: request.kind,
                    origin_imp_id: identity?.origin ?? null,
                    parent_id: request.base ?? null,
                    storage_key: arrival.storage_key,
                    digest: stage.digest,
                    part_digests: stage.partDigests,
                    source_digest: null,
                    seal_error: null,
                    seal_retry_at: stage.digest === null ? nowMs + 3_600_000 : null,
                    state: 'ready',
                    parts: JSON.stringify(stage.parts),
                    meta: meta === null ? null : JSON.stringify(meta),
                    size_bytes: stage.sizeBytes,
                    created_at: request.createdAtMs ?? nowMs,
                    last_used_at: nowMs,
                  })
                  .execute();
              });

              const held = await holds.holdFiles(trx, id, request.hold);

              if (held !== null) {
                return held;
              }

              await transactions.write(trx, async (active) => {
                await stage.commit();
                await active.db.deleteFrom('artifact_arrivals').where('id', '=', id).execute();
              });

              await holds.dropFiles(trx, baseHold);

              return stage.digest;
            });
          });

          if (isRefused(made)) {
            return made;
          }

          committed = true;

          if (made !== null) {
            deps.rememberDigest(arrival.storage_key, made, made);
          }

          return await readCreated(id);
        } catch (error) {
          if (deps.isDiskFull(error)) {
            return buildRefused('DISK_FULL', `Not enough disk room to save ${id}.`);
          }

          throw error;
        } finally {
          if (!committed) {
            await removeArrival(arrival);
          }
        }
      }),
    );
  };

  const reclaim = (isDryRun: boolean): Promise<readonly string[]> =>
    deps.gate.join(async () => {
      const rows = await transactions
        .read()
        .selectFrom('artifact_arrivals')
        .selectAll()
        .orderBy('id')
        .execute();

      const reclaimed: string[] = [];

      for (const arrival of rows) {
        const result = await ids.tryRunExclusive(arrival.id, async () => {
          const current = await transactions
            .read()
            .selectFrom('artifact_arrivals')
            .select('id')
            .where('id', '=', arrival.id)
            .where('stage_key', '=', arrival.stage_key)
            .executeTakeFirst();

          if (current === undefined) {
            return false;
          }

          if (isDryRun) {
            return (await deps.probeWorkArrival?.(transactions.read(), arrival)) !== true;
          }

          const removed = await toSettledResult(removeArrival(arrival));

          if (removed.status === 'rejected') {
            getImpdLogger('artifact').warning('could not reclaim arrival {id}: {error}', {
              id: arrival.id,
              error: removed.reason,
            });

            return false;
          }

          return removed.value;
        });

        if (result.ran && result.value) {
          reclaimed.push(arrival.id);
        }
      }

      return reclaimed;
    });

  return { create, reclaim };
}

function buildArrivalHold(id: string): Hold {
  return { holder: toTagged<Holder>(`files-arrival:${id}`) };
}

function isNewFilesID(id: string): boolean {
  return /^[a-z\d][a-z\d-]*$/iu.test(id) && !/^(?:imp|new|fetch)-/u.test(id);
}
