import type { ImpQueries } from './open-database';

export function readImpMove(db: ImpQueries, id: string) {
  return db
    .selectFrom('imps')
    .select(['state', 'move_state', 'move_ticket_id'])
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
}
