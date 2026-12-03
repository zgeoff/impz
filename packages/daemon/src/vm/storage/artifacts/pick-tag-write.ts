import { toStoredTag } from './to-stored-tag';
import type { ArtifactKind, Tag, TagWrite } from './types';

interface TagWriteInput {
  readonly tag: Tag;
  readonly kind: ArtifactKind;

  // null before the artifact exists
  readonly artifactId: string | null;

  // the artifact that the tag names now
  readonly namedId: string | null;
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

  if (input.namedId === input.artifactId) {
    return { kind: 'keep' };
  }

  if (input.tag.scope === 'images' || isSleepTag) {
    return { kind: 'move' };
  }

  return {
    kind: 'refuse',
    refusal: { code: 'ARTIFACT_TAG_TAKEN', tag: stored, artifactId: input.namedId },
  };
}
