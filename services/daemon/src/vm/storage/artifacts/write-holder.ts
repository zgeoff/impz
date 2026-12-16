import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import { isArtifactHolder } from './is-artifact-holder';
import { pickHoldRefusal } from './pick-hold-refusal';
import { readArtifactState } from './read-artifact-state';
import type { HoldArtifactResult } from './types';

export async function writeHolder(
  trx: ImpTransaction,
  artifactId: string,
  holder: string,
): Promise<HoldArtifactResult> {
  if (!isArtifactHolder(holder)) {
    return { kind: 'refused', refusal: { code: 'ARTIFACT_HOLDER_INVALID', holder } };
  }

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
