import type { ImpQueries } from './open-database';

// The createdAt of the sleep memory that a guest of the imp resumed from, or null
export async function readSpentMemoryAt(db: ImpQueries, impId: string): Promise<number | null> {
  const row = await db
    .selectFrom('imps')
    .select('spent_memory_at')
    .where('id', '=', impId)
    .executeTakeFirst();

  return row?.spent_memory_at ?? null;
}
