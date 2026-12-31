import type { ImpQueries } from '../../../platform/db/open-database';
import type { EvictableImage } from '../types';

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
          .where('artifacts.last_used_at', '=', unused.lastUsedAt);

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

function selectEvictable(db: ImpQueries) {
  return db
    .selectFrom('artifacts')
    .select(['artifacts.id', 'artifacts.size_bytes', 'artifacts.last_used_at'])
    .where('artifacts.kind', '=', 'image')
    .where('artifacts.state', '=', 'ready')
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom('file_holds')
            .select('file_holds.artifact_id')
            .whereRef('file_holds.artifact_id', '=', 'artifacts.id')
            .where((hold) =>
              hold.not(
                hold.exists(
                  hold
                    .selectFrom('artifact_tags as tag')
                    .select('tag.artifact_id')
                    .whereRef('tag.scope', '=', 'file_holds.holder')
                    .whereRef('tag.name', '=', 'file_holds.label'),
                ),
              ),
            ),
        ),
      ),
    )
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom('artifact_tags')
            .select('artifact_tags.artifact_id')
            .whereRef('artifact_tags.artifact_id', '=', 'artifacts.id')
            .where('artifact_tags.alias_of', 'is not', null),
        ),
      ),
    )
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom('artifact_tags')
          .select('artifact_tags.artifact_id')
          .whereRef('artifact_tags.artifact_id', '=', 'artifacts.id')
          .where('artifact_tags.scope', '=', 'images'),
      ),
    );
}

async function readNames(db: ImpQueries, id: string): Promise<string[]> {
  const rows = await db
    .selectFrom('artifact_tags')
    .select('name')
    .where('artifact_id', '=', id)
    .where('scope', '=', 'images')
    .orderBy('name')
    .execute();

  return rows.map((row) => row.name);
}
