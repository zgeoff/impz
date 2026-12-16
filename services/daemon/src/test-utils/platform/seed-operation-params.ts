import type { JsonValue } from '@impz/durable';
import type { ImpDatabase } from '../../platform/db/open-database';

// Replaces the params of a stored operation, as an older impd's schema would have written them.
export async function seedOperationParams(
  db: ImpDatabase,
  operationId: string,
  params: JsonValue,
): Promise<void> {
  await db
    .updateTable('operations')
    .set({ params: JSON.stringify(params) })
    .where('id', '=', operationId)
    .execute();
}
