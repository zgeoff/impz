import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import { pickHoldRefusal } from './pick-hold-refusal';
import { pickTagWrite } from './pick-tag-write';
import { readArtifactState } from './read-artifact-state';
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

  const existing = await trx
    .selectFrom('artifact_tags')
    .select('artifact_id')
    .where('scope', '=', stored.scope)
    .where('name', '=', stored.name)
    .executeTakeFirst();

  const write = pickTagWrite({
    tag,
    kind: artifact.kind,
    artifactId,
    namedId: existing?.artifact_id ?? null,
  });

  if (write.kind === 'refuse') {
    return { kind: 'refused', refusal: write.refusal };
  }

  if (write.kind === 'insert') {
    await trx
      .insertInto('artifact_tags')
      .values({ scope: stored.scope, name: stored.name, artifact_id: artifactId })
      .execute();
  }

  if (write.kind === 'move') {
    await trx
      .updateTable('artifact_tags')
      .set({ artifact_id: artifactId })
      .where('scope', '=', stored.scope)
      .where('name', '=', stored.name)
      .execute();
  }

  return { kind: 'held' };
}
