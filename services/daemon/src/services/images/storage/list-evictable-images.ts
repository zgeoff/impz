import type { ImpQueries } from '../../../platform/db/open-database';

// An image with only legacy tags and no aliases. Eviction drops its image names.
export interface EvictableImage {
  readonly id: string;
  readonly names: readonly string[];
  readonly sizeBytes: number;
  readonly lastUsedAt: number;
}

export async function listEvictableImages(db: ImpQueries): Promise<EvictableImage[]> {
  const rows = await selectEvictable(db).execute();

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

// the image as it is now, when it is still evictable and unused since `lastUsedAt`
export async function readEvictableImage(
  db: ImpQueries,
  id: string,
  lastUsedAt: number,
): Promise<EvictableImage | undefined> {
  const row = await selectEvictable(db)
    .where('artifacts.id', '=', id)
    .where('artifacts.last_used_at', '=', lastUsedAt)
    .executeTakeFirst();

  return row === undefined
    ? undefined
    : {
        id: row.id,
        names: await readNames(db, row.id),
        sizeBytes: row.size_bytes,
        lastUsedAt: row.last_used_at,
      };
}

// An imp that holds an image uses it, so a pass records each as just used.
export async function updateHeldImageUse(db: ImpQueries, at: number): Promise<void> {
  await db
    .updateTable('artifacts')
    .set({ last_used_at: at })
    .where('kind', 'in', ['image', 'template'])
    .where('last_used_at', '<', at)
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom('artifact_holders')
          .select('artifact_holders.artifact_id')
          .whereRef('artifact_holders.artifact_id', '=', 'artifacts.id')
          .where('artifact_holders.holder', 'like', 'imp:%'),
      ),
    )
    .execute();
}
