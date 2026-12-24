import { join } from 'node:path';
import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import type { ImpDatabase, ImpQueries } from '../../platform/db/open-database';
import { ArtifactCreateParamsSchema } from '../../vm/storage/artifacts/artifact-create-params-schema';
import { parsePartDigests } from '../../vm/storage/artifacts/parse-part-digests';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import { writeHolder } from '../../vm/storage/artifacts/write-holder';
import type { DiskBudget } from '../../vm/storage/disk-budget';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import type { StorageGate } from '../../vm/storage/storage-gate';
import { buildRefused } from '../build-refused';
import { isRefused } from '../is-refused';
import { toCoreImpID } from '../to-core-imp-id';
import type { Files, Hold, Holder, NewFiles, Refused, SavedFiles, Trx } from '../types';
import { catchRefusal } from './catch-refusal';
import type { Transactions } from './create-transactions';
import { getOpenTrx } from './create-transactions';

export interface FilesDeps {
  readonly db: ImpDatabase;
  readonly storage: Pick<
    StorageBackend,
    'writeArtifactTree' | 'renameArtifact' | 'removeArtifact' | 'openPart'
  >;
  readonly artifacts: Pick<ArtifactService, 'waitForSeals'>;
  readonly storageGate: Pick<StorageGate, 'join'>;
  readonly diskBudget: Pick<DiskBudget, 'requireRoom'>;
}

const KindSchema = ArtifactCreateParamsSchema.shape.kind;

// Saved files over the artifact tables: each is an artifact with one disk. A hold's label is a tag
// whose scope is the holder.
export function createFiles(
  deps: Readonly<FilesDeps>,
  transactions: Pick<Transactions, 'transact' | 'requireOutsideTrx'>,
): Files {
  const listFiles: Files['listFiles'] = (filter, trx) => {
    if (trx === undefined) {
      transactions.requireOutsideTrx();
    }

    const db = trx === undefined ? deps.db : getOpenTrx(trx).db;

    return readSavedFiles(db, filter);
  };

  const writeRow = (files: NewFiles, bytes: number) =>
    transactions.transact(async (trx) => {
      await getOpenTrx(trx)
        .db.insertInto('artifacts')
        .values({
          id: files.id,
          kind: KindSchema.parse(files.kind),
          origin_imp_id: files.origin,
          parent_id: null,
          storage_key: files.id,
          digest: null,
          seal_error: null,
          source_digest: null,
          state: 'ready',
          parts: JSON.stringify(['disk']),
          meta: JSON.stringify({ diskBytes: files.diskBytes }),
          size_bytes: bytes,
          created_at: files.createdAtMs,
          last_used_at: files.createdAtMs,
          seal_deferred: 1,
        })
        .execute();

      return holdFiles(trx, files.id, { holder: files.holder });
    });

  const requireOne = async (id: string): Promise<SavedFiles> => {
    const [found] = await listFiles({ ids: [id] });

    invariant(found, `the files ${id} were written and are gone`);

    return found;
  };

  return {
    listFiles,
    holdFiles,
    createFiles: (files, write) =>
      catchRefusal(() =>
        deps.storageGate.join(async () => {
          const present = await listFiles({ ids: [files.id] });

          if (present.length > 0) {
            const held = await transactions.transact((trx) =>
              holdFiles(trx, files.id, { holder: files.holder }),
            );

            return isRefused(held) ? held : requireOne(files.id);
          }

          await deps.diskBudget.requireRoom(files.sealed.bytes);

          const stageKey = `fetch-${files.id}`;

          // what a killed impd left of the same files, which no row names
          await deps.storage.removeArtifact(stageKey);
          await deps.storage.removeArtifact(files.id);

          const bytes = await deps.storage.writeArtifactTree(stageKey, async (directory) => {
            const path = join(directory, 'disk.ext4');

            await write(path);

            const digest = await hashFile(path);

            invariant(digest === files.sealed.digest, `the files ${files.id} arrived changed`);
          });

          await deps.storage.renameArtifact(stageKey, files.id);

          const written = await writeRow(files, bytes);

          return isRefused(written) ? written : requireOne(files.id);
        }),
      ),
    dropFiles: async (trx, holder, id) => {
      const db = getOpenTrx(trx).db;

      await db
        .deleteFrom('artifact_holders')
        .where('holder', '=', holder)
        .$if(id !== undefined, (query) => query.where('artifact_id', '=', id ?? ''))
        .execute();

      await db
        .deleteFrom('artifact_tags')
        .where('scope', '=', holder)
        .$if(id !== undefined, (query) => query.where('artifact_id', '=', id ?? ''))
        .execute();
    },
    readPath: (id) => deps.storage.openPart(id, 'disk'),
    sealFiles: async (ids, signal) => {
      await deps.artifacts.waitForSeals(ids, signal);

      const found = await listFiles({ ids });

      return ids.map((id) => {
        const files = found.find((each) => each.id === id);

        invariant(files?.sealed, `the files ${id} were sealed and have no digest`);

        return files;
      });
    },
  };
}

const MetaSchema = z.object({ diskBytes: z.number() });

async function readSavedFiles(
  db: ImpQueries,
  filter: Parameters<Files['listFiles']>[0],
): Promise<SavedFiles[]> {
  const ids = filter.ids;
  const holder = filter.holder;
  const kind = filter.kind;

  const rows = await db
    .selectFrom('artifacts')
    .selectAll()
    .where('state', '=', 'ready')
    .$if(ids !== undefined, (query) => query.where('id', 'in', [...(ids ?? [])]))
    .$if(kind !== undefined, (query) => query.where('kind', '=', KindSchema.parse(kind)))
    .$if(holder !== undefined, (query) =>
      query.where('id', 'in', (eb) =>
        eb
          .selectFrom('artifact_holders')
          .select('artifact_id')
          .where('holder', '=', holder ?? ''),
      ),
    )
    .orderBy('created_at')
    .orderBy('id')
    .execute();

  const found = rows.map((row) => row.id);

  const holders = await db
    .selectFrom('artifact_holders')
    .selectAll()
    .where('artifact_id', 'in', found)
    .execute();

  const tags = await db
    .selectFrom('artifact_tags')
    .select(['artifact_id', 'scope', 'name'])
    .where('artifact_id', 'in', found)
    .execute();

  return rows.map((row) => {
    const digests = parsePartDigests(row.part_digests, ['disk']);
    const disk = digests?.parts.disk;
    const meta: unknown = JSON.parse(row.meta ?? 'null');
    const sized = MetaSchema.safeParse(meta);

    return {
      id: row.id,
      kind: row.kind,
      origin: row.origin_imp_id === null ? null : toCoreImpID(row.origin_imp_id),
      diskBytes: sized.success ? sized.data.diskBytes : row.size_bytes,
      sealed: disk === undefined ? null : { digest: disk.digest, bytes: disk.sizeBytes },
      createdAtMs: row.created_at,
      holds: holders
        .filter((each) => each.artifact_id === row.id)
        .map((each): Hold => {
          const tag = tags.find((one) => one.artifact_id === row.id && one.scope === each.holder);
          const named = toTagged<Holder>(each.holder);

          return tag === undefined ? { holder: named } : { holder: named, label: tag.name };
        }),
    };
  });
}

async function holdFiles(trx: Trx, id: string, hold: Hold): Promise<Refused | null> {
  const db = getOpenTrx(trx).db;

  const held = await writeHolder(db, id, hold.holder);

  if (held.kind === 'refused') {
    return buildRefused('CONFLICT', `the files ${id} can't be held: ${held.refusal.code}`);
  }

  if (hold.label !== undefined) {
    await db
      .insertInto('artifact_tags')
      .values({
        scope: hold.holder,
        name: hold.label,
        artifact_id: id,
        alias_of: null,
        ref: null,
        created_at: null,
      })
      .onConflict((conflict) => conflict.doNothing())
      .execute();
  }

  return null;
}

async function hashFile(path: string): Promise<string> {
  const hasher = new Bun.CryptoHasher('sha256');

  for await (const chunk of Bun.file(path).stream()) {
    hasher.update(chunk);
  }

  return `sha256:${hasher.digest('hex')}`;
}
