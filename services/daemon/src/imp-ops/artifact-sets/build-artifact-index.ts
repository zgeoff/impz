import { INDEX_MEDIA_TYPE } from '../../features/moves/sets/constants';
import type { OciIndex } from '../../features/moves/sets/types';

export interface IndexEntry {
  readonly digest: string;
  readonly size: number;
  readonly artifactType: string;
  readonly annotations: Readonly<Record<string, string>>;
}

export function buildArtifactIndex(
  entries: readonly IndexEntry[],
  annotations: Readonly<Record<string, string>>,
): OciIndex {
  return {
    schemaVersion: 2,
    mediaType: INDEX_MEDIA_TYPE,
    manifests: entries.map((entry) => ({
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
      digest: entry.digest,
      size: entry.size,
      artifactType: entry.artifactType,
      annotations: entry.annotations,
    })),
    annotations,
  };
}
