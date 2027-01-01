import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import { pickHoldRefusal } from './pick-hold-refusal';
import { pickTagWrite } from './pick-tag-write';
import { readArtifactState } from './read-artifact-state';
import { readTaggedID } from './read-tagged-id';
import { toStoredTag } from './to-stored-tag';
import type { HoldArtifactResult, Tag } from './types';

export async function writeTag(
  trx: ImpTransaction,
  artifactId: string,
  tag: Tag,
): Promise<HoldArtifactResult> {
  const artifact = await readArtifactState(trx, artifactId);

  const holdRefusal = pickHoldRefusal(artifactId, artifact);

  if (holdRefusal !== null || artifact === undefined) {
    return {
      kind: 'refused',
      refusal: holdRefusal ?? { code: 'ARTIFACT_MISSING', artifactId },
    };
  }

  const stored = toStoredTag(tag);

  const namedId = await readTaggedID(trx, stored);

  const write = pickTagWrite({ tag, kind: artifact.kind, artifactId, namedId });

  if (write.kind === 'refuse') {
    return { kind: 'refused', refusal: write.refusal };
  }

  if (write.kind === 'keep') {
    return { kind: 'held' };
  }

  if (write.kind === 'insert') {
    await trx
      .insertInto('file_holds')
      .values({ artifact_id: artifactId, holder: stored.scope, label: stored.name })
      .execute();
  } else {
    await trx
      .updateTable('file_holds')
      .set({ artifact_id: artifactId })
      .where('holder', '=', stored.scope)
      .where('label', '=', stored.name)
      .execute();
  }

  return { kind: 'held' };
}
