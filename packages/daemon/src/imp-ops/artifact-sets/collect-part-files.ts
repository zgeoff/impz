import type { PartName } from '../../vm/storage/artifacts/types';
import { ArtifactSetError } from './artifact-set-error';
import { toPartFileName } from './to-part-file-name';

// The file of each part of a fetched artifact. A part that two layers name, or an artifact with no
// disk, would commit a digest for files that were never stored, so both are refused.
export function collectPartFiles(artifactId: string, parts: readonly PartName[]): string[] {
  const files = parts.map((part) => toPartFileName(part));

  if (!parts.includes('disk')) {
    throw new ArtifactSetError('SET_INVALID', `artifact ${artifactId} names no disk part`);
  }

  if (new Set(files).size !== files.length) {
    throw new ArtifactSetError('SET_INVALID', `artifact ${artifactId} names a part twice`);
  }

  return files;
}
