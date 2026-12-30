import { toTagged } from '@zgeoff/std';
import * as z from 'zod';
import type { ArtifactRow } from '../../platform/db/artifact-row';
import type { ImpQueries } from '../../platform/db/open-database';
import type { FilesID } from '../tables/types';
import { readFileMetadata } from './read-file-metadata';
import type { FileStorage, FilesFilter, SavedFiles, SavedHold } from './types';

export async function readSavedFiles(
  db: ImpQueries,
  storage: Pick<FileStorage, 'readDiskBytes'>,
  filter: Readonly<FilesFilter>,
  readDigest: (row: Readonly<ArtifactRow>) => string | null,
): Promise<readonly SavedFiles[]> {
  let query = db.selectFrom('artifacts').selectAll().where('state', '=', 'ready');

  if (filter.id !== undefined) {
    query = query.where('id', '=', filter.id);
  }

  if (filter.origin !== undefined) {
    query = query.where('origin_imp_id', '=', filter.origin);
  }

  if (filter.kind !== undefined) {
    query = query.where('kind', '=', filter.kind);
  }

  const rows = await query.orderBy('created_at').orderBy('id').execute();

  const saved: SavedFiles[] = [];

  for (const row of rows) {
    const raw: unknown = JSON.parse(row.parts);
    const parts = z.array(z.string()).parse(raw);

    if (!parts.includes('disk') && !parts.includes('zfs-stream')) {
      continue;
    }

    const holds = await db
      .selectFrom('file_holds')
      .select(['holder', 'label'])
      .where('artifact_id', '=', row.id)
      .orderBy('holder')
      .orderBy('label')
      .execute();

    if (
      (filter.holder !== undefined || filter.label !== undefined) &&
      !holds.some(
        (hold) =>
          (filter.holder === undefined || filter.holder === hold.holder) &&
          (filter.label === undefined || filter.label === hold.label),
      )
    ) {
      continue;
    }

    const metadata = readFileMetadata(row.meta, row.origin_imp_id);

    const diskBytes = await storage.readDiskBytes(row.storage_key);

    saved.push({
      id: toTagged<FilesID>(row.id),
      kind: row.kind,
      origin: metadata.origin,
      wasPending: metadata.wasPending,
      memory: metadata.memory,
      diskBytes: diskBytes ?? metadata.diskBytes ?? 0,
      createdAtMs: row.created_at,
      digest: readDigest(row),
      isMissing: diskBytes === null,
      holds: holds
        .filter((hold) => !hold.holder.startsWith('files-'))
        .map((hold) => toSavedHold(hold)),
    });
  }

  return saved;
}

function toSavedHold(hold: Readonly<{ holder: string; label: string | null }>): SavedHold {
  const separator = hold.holder.indexOf(':');

  return {
    feature: separator === -1 ? hold.holder : hold.holder.slice(0, separator),
    key: separator === -1 ? '' : hold.holder.slice(separator + 1),
    ...(hold.label === null ? {} : { label: hold.label }),
  };
}
