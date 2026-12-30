import type { ImpDatabase } from '../../platform/db/open-database';

export async function seedOperationWithoutUndo(
  db: ImpDatabase,
  operationID: string,
  step: string,
  marker: 'null' | null,
): Promise<void> {
  await db
    .updateTable('operation_steps')
    .set({ undo_record: marker })
    .where('operation_id', '=', operationID)
    .where('name', '=', step)
    .returning('operation_id')
    .executeTakeFirstOrThrow();
}
