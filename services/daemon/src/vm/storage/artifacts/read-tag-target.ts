import type { ImpQueries } from '../../../platform/db/open-database';
import type { ArtifactKind, StoredTag } from './types';

interface TagTarget {
  readonly artifactId: string;
  readonly kind: ArtifactKind;

  // the tag is an alias, and the artifact is the one that the alias's image name has
  readonly isAlias: boolean;
}

export async function readTagTarget(
  db: ImpQueries,
  tag: Readonly<StoredTag>,
): Promise<TagTarget | undefined> {
  const alias =
    tag.scope === 'images'
      ? await db
          .selectFrom('image_aliases')
          .select('name')
          .where('alias', '=', tag.name)
          .executeTakeFirst()
      : undefined;

  const held = await db
    .selectFrom('file_holds')
    .innerJoin('artifacts', 'artifacts.id', 'file_holds.artifact_id')
    .select(['artifacts.id', 'artifacts.kind'])
    .where('file_holds.holder', '=', tag.scope)
    .where('file_holds.label', '=', alias?.name ?? tag.name)
    .executeTakeFirst();

  return held && { artifactId: held.id, kind: held.kind, isAlias: alias !== undefined };
}
