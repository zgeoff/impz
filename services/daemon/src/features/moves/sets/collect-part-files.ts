import type { ArtifactKind } from '../../../core/files/artifacts/types';
import type { PartName } from '../../../vm/storage/types';
import { ArtifactSetError } from './artifact-set-error';
import { toKindParts } from './to-kind-parts';
import { toPartFileName } from './to-part-file-name';

// The file of each part of a fetched artifact. An artifact whose parts differ from its kind's would
// commit a digest for files that this host never reads, so it is refused. A checkpoint history's
// layers must come in order, since its header's entry `i` is layer `i`.
export function collectPartFiles(
  artifactId: string,
  kind: ArtifactKind,
  parts: readonly PartName[],
): string[] {
  const wanted = toKindParts(kind, parts.length);
  const isOrdered = kind === 'checkpoint-history';

  const matches =
    wanted !== null &&
    parts.length === wanted.length &&
    wanted.every((part, at) => (isOrdered ? parts[at] === part : parts.includes(part)));

  if (!matches) {
    throw new ArtifactSetError(
      'SET_INVALID',
      `artifact ${artifactId} of kind ${kind} names parts [${parts.join(', ')}], not [${wanted?.join(', ') ?? 'a list it may name'}]`,
    );
  }

  return parts.map((part) => toPartFileName(part));
}
