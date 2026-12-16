import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import { pickHoldRefusal } from './pick-hold-refusal';
import { pickTagWrite } from './pick-tag-write';
import { readArtifactState } from './read-artifact-state';
import { toStoredTag } from './to-stored-tag';
import type { HoldArtifactResult, Tag, TagDetail } from './types';

export async function writeTag(
  trx: ImpTransaction,
  artifactId: string,
  tag: Tag,
  detail?: Readonly<TagDetail>,
): Promise<HoldArtifactResult> {
  const tagDetail = detail ?? { ref: null, atMs: 0 };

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
    .leftJoin('artifacts', 'artifacts.id', 'artifact_tags.artifact_id')
    .select(['artifact_tags.artifact_id', 'artifact_tags.alias_of', 'artifacts.kind'])
    .where('artifact_tags.scope', '=', stored.scope)
    .where('artifact_tags.name', '=', stored.name)
    .executeTakeFirst();

  const write = pickTagWrite({
    tag,
    kind: artifact.kind,
    artifactId,
    namedId: existing?.artifact_id ?? null,
    namedKind: existing?.kind ?? null,
    isAlias: existing !== undefined && existing.alias_of !== null,
  });

  if (write.kind === 'refuse') {
    return { kind: 'refused', refusal: write.refusal };
  }

  if (write.kind === 'insert') {
    await trx
      .insertInto('artifact_tags')
      .values({
        scope: stored.scope,
        name: stored.name,
        artifact_id: artifactId,
        alias_of: null,
        ref: tagDetail.ref,
        created_at: stored.scope === 'images' ? tagDetail.atMs : null,
      })
      .execute();
  }

  // an image name keeps the time it was first written, and its aliases follow it
  if (write.kind === 'move') {
    await trx
      .updateTable('artifact_tags')
      .set({ artifact_id: artifactId, ...(tagDetail.ref !== null && { ref: tagDetail.ref }) })
      .where('scope', '=', stored.scope)
      .where('name', '=', stored.name)
      .execute();

    if (stored.scope === 'images') {
      await trx
        .updateTable('artifact_tags')
        .set({ artifact_id: artifactId })
        .where('scope', '=', 'images')
        .where('alias_of', '=', stored.name)
        .execute();
    }
  }

  return { kind: 'held' };
}
