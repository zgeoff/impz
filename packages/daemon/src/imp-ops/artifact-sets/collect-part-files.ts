import type { ArtifactKind, PartName } from '../../vm/storage/artifacts/types';
import { ArtifactSetError } from './artifact-set-error';
import { toKindParts } from './to-kind-parts';
import { toPartFileName } from './to-part-file-name';

// The file of each part of a fetched artifact. An artifact whose parts differ from its kind's would
// commit a digest for files that this host never reads, so it is refused.
export function collectPartFiles(
  artifactId: string,
  kind: ArtifactKind,
  parts: readonly PartName[],
): string[] {
  const wanted = toKindParts(kind);

  if (parts.length !== wanted.length || !wanted.every((part) => parts.includes(part))) {
    throw new ArtifactSetError(
      'SET_INVALID',
      `artifact ${artifactId} of kind ${kind} names parts [${parts.join(', ')}], not [${wanted.join(', ')}]`,
    );
  }

  return parts.map((part) => toPartFileName(part));
}
