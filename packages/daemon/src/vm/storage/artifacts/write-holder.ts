import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import { requireReadyArtifact } from './require-ready-artifact';

export async function writeHolder(
  trx: ImpTransaction,
  artifactId: string,
  holder: string,
): Promise<void> {
  await requireReadyArtifact(trx, artifactId);

  await trx
    .insertInto('artifact_holders')
    .values({ artifact_id: artifactId, holder })
    .onConflict((conflict) => conflict.doNothing())
    .execute();
}
