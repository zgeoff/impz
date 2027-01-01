import type { ImpQueries } from '../../platform/db/open-database';
import type { EvictableImage } from '../../services/images/types';

// With `unused`, it lists that image alone, and only while nobody used it after `lastUsedAt`.
export async function listEvictableImages(
  db: ImpQueries,
  unused?: Readonly<Pick<EvictableImage, 'id' | 'lastUsedAt'>>,
): Promise<EvictableImage[]> {
  const evictable = selectEvictable(db);

  const query =
    unused === undefined
      ? evictable
      : evictable
          .where('artifacts.id', '=', unused.id)
          .where('image_file_metadata.last_used_at', '=', unused.lastUsedAt);

  const rows = await query.execute();

  return Promise.all(
    rows.map(async (row) => ({
      id: row.id,
      names: await readNames(db, row.id),
      sizeBytes: row.size_bytes,
      lastUsedAt: row.last_used_at,
    })),
  );
}

// An image that names alone hold, none of them with an alias
function selectEvictable(db: ImpQueries) {
  return db
    .selectFrom('artifacts')
    .innerJoin('image_file_metadata', 'image_file_metadata.files_id', 'artifacts.id')
    .select(['artifacts.id', 'artifacts.size_bytes', 'image_file_metadata.last_used_at'])
    .where('artifacts.kind', '=', 'image')
    .where('artifacts.state', '=', 'ready')
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom('file_holds')
          .select('file_holds.artifact_id')
          .whereRef('file_holds.artifact_id', '=', 'artifacts.id')
          .where('file_holds.holder', '=', 'images'),
      ),
    )
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom('file_holds')
            .leftJoin('image_aliases', 'image_aliases.name', 'file_holds.label')
            .select('file_holds.artifact_id')
            .whereRef('file_holds.artifact_id', '=', 'artifacts.id')
            .where((hold) =>
              hold.or([
                hold('file_holds.holder', '!=', 'images'),
                hold('image_aliases.alias', 'is not', null),
              ]),
            ),
        ),
      ),
    );
}

async function readNames(db: ImpQueries, id: string): Promise<string[]> {
  const rows = await db
    .selectFrom('file_holds')
    .innerJoin('image_names', 'image_names.name', 'file_holds.label')
    .select('image_names.name')
    .where('file_holds.artifact_id', '=', id)
    .where('file_holds.holder', '=', 'images')
    .orderBy('image_names.name')
    .execute();

  return rows.map((row) => row.name);
}
