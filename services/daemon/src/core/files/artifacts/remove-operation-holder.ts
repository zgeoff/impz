import type { ImpQueries } from '../../../platform/db/open-database';
import { buildOperationHolder } from './build-operation-holder';

export async function removeOperationHolder(db: ImpQueries, operationId: string): Promise<void> {
  await db
    .deleteFrom('file_holds')
    .where('holder', '=', buildOperationHolder(operationId))
    .where('label', 'is', null)
    .execute();
}
