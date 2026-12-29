import type { ImpQueries } from './open-database';

export async function removeTokenGrants(
  trx: ImpQueries,
  impIds: readonly string[],
  names: readonly string[],
): Promise<number> {
  const removed = await trx
    .deleteFrom('grants')
    .where('secret_name', 'in', names)
    .where('imp_id', 'in', impIds)
    .executeTakeFirst();

  return Number(removed.numDeletedRows);
}
