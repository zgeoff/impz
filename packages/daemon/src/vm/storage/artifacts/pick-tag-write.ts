import { toStoredTag } from './to-stored-tag';
import type { ArtifactKind, Tag, TagWrite } from './types';

interface TagWriteInput {
  readonly tag: Tag;
  readonly kind: ArtifactKind;

  // null before the artifact exists
  readonly artifactId: string | null;

  // the artifact that the tag names now
  readonly namedId: string | null;

  // the kind of that artifact
  readonly namedKind?: ArtifactKind | null;

  // the tag that exists is an alias of an image name, which no write takes
  readonly isAlias?: boolean;
}

export function pickTagWrite(input: Readonly<TagWriteInput>): TagWrite {
  const stored = toStoredTag(input.tag);
  const isImpScope = typeof input.tag.scope === 'object';
  const isSleepTag = isImpScope && input.tag.name === 'sleep';

  if (isSleepTag && input.kind !== 'sleep') {
    return { kind: 'refuse', refusal: { code: 'ARTIFACT_TAG_RESERVED', tag: stored } };
  }

  if (input.namedId === null) {
    return { kind: 'insert' };
  }

  if (input.isAlias === true) {
    return {
      kind: 'refuse',
      refusal: { code: 'ARTIFACT_TAG_TAKEN', tag: stored, artifactId: input.namedId },
    };
  }

  if (input.namedId === input.artifactId) {
    return { kind: 'keep' };
  }

  // a template keeps its name until an imp makes it again
  const isTemplateTaken = input.namedKind === 'template' && input.kind !== 'template';

  if (input.tag.scope === 'images' && isTemplateTaken) {
    return {
      kind: 'refuse',
      refusal: { code: 'ARTIFACT_TAG_TAKEN', tag: stored, artifactId: input.namedId },
    };
  }

  if (input.tag.scope === 'images' || isSleepTag) {
    return { kind: 'move' };
  }

  return {
    kind: 'refuse',
    refusal: { code: 'ARTIFACT_TAG_TAKEN', tag: stored, artifactId: input.namedId },
  };
}
