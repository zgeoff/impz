import invariant from 'tiny-invariant';
import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import { writeArtifactHold } from '../../../platform/db/write-artifact-hold';
import { isArtifactHolder } from './is-artifact-holder';
import type { HoldArtifactResult } from './types';

export async function writeHolder(
  trx: ImpTransaction,
  artifactId: string,
  holder: string,
): Promise<HoldArtifactResult> {
  if (!isArtifactHolder(holder)) {
    return { kind: 'refused', refusal: { code: 'ARTIFACT_HOLDER_INVALID', holder } };
  }

  const result = await writeArtifactHold(trx, artifactId, { holder });

  invariant(result !== 'label-taken', 'An unlabelled hold cannot conflict with a label.');

  if (result === 'held') {
    return { kind: 'held' };
  }

  const code = result === 'missing' ? 'ARTIFACT_MISSING' : 'ARTIFACT_REMOVING';

  return { kind: 'refused', refusal: { code, artifactId } };
}
