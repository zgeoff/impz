import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import { pickHoldRefusal } from './pick-hold-refusal';
import { readArtifactState } from './read-artifact-state';
import type { HoldArtifactResult } from './types';

export async function writeHolder(
  trx: ImpTransaction,
  artifactId: string,
  holder: string,
): Promise<HoldArtifactResult> {
  const artifact = await readArtifactState(trx, artifactId);

  const refusal = pickHoldRefusal(artifactId, artifact);

  if (refusal !== null) {
    return { kind: 'refused', refusal };
  }

  await trx
    .insertInto('artifact_holders')
    .values({ artifact_id: artifactId, holder })
    .onConflict((conflict) => conflict.doNothing())
    .execute();

  return { kind: 'held' };
}
