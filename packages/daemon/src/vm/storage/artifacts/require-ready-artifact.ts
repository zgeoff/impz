import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import { ArtifactMissingError } from './artifact-missing-error';
import { ArtifactRemovingError } from './artifact-removing-error';

// Refuses a row that retention has marked for removal, so a hold never lands on files that are
// going. Retention marks a row only when it has no holder, and both run in a transaction.
export async function requireReadyArtifact(trx: ImpTransaction, artifactId: string): Promise<void> {
  const row = await trx
    .selectFrom('artifacts')
    .select('state')
    .where('id', '=', artifactId)
    .executeTakeFirst();

  if (row === undefined) {
    throw new ArtifactMissingError(artifactId);
  }

  if (row.state === 'removing') {
    throw new ArtifactRemovingError(artifactId);
  }
}
