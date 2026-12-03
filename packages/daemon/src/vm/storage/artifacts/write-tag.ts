import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import { ArtifactTagTakenError } from './artifact-tag-taken-error';
import { isMovingTag } from './is-moving-tag';
import { requireReadyArtifact } from './require-ready-artifact';
import { toStoredTag } from './to-stored-tag';
import type { Tag } from './types';

export async function writeTag(trx: ImpTransaction, artifactId: string, tag: Tag): Promise<void> {
  await requireReadyArtifact(trx, artifactId);

  const stored = toStoredTag(tag);

  const existing = await trx
    .selectFrom('artifact_tags')
    .select('artifact_id')
    .where('scope', '=', stored.scope)
    .where('name', '=', stored.name)
    .executeTakeFirst();

  if (existing === undefined) {
    await trx
      .insertInto('artifact_tags')
      .values({ scope: stored.scope, name: stored.name, artifact_id: artifactId })
      .execute();

    return;
  }

  if (existing.artifact_id === artifactId) {
    return;
  }

  if (!isMovingTag(tag)) {
    throw new ArtifactTagTakenError(`${stored.scope}/${stored.name}`, existing.artifact_id);
  }

  await trx
    .updateTable('artifact_tags')
    .set({ artifact_id: artifactId })
    .where('scope', '=', stored.scope)
    .where('name', '=', stored.name)
    .execute();
}
