import type { ImpQueries } from './open-database';

// The sleep memory that a guest resumed from, named by the createdAt of its snapshot metadata
export async function writeSpentMemory(
  trx: ImpQueries,
  impId: string,
  createdAt: number,
): Promise<void> {
  await trx
    .updateTable('imps')
    .set({ spent_memory_at: createdAt })
    .where('id', '=', impId)
    .execute();
}
