import type { ImpQueries } from '../../../platform/db/open-database';

// drops the hold that one operation put on each artifact it read or wrote
export async function removeOperationHolder(db: ImpQueries, operationId: string): Promise<void> {
  await db
    .deleteFrom('artifact_holders')
    .where('holder', '=', `operation:${operationId}`)
    .execute();
}
