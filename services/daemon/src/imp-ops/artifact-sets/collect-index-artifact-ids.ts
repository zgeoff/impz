import { ANNOTATION_ARTIFACT_ID } from './constants';
import type { OciIndex } from './types';

// the ID of each artifact that the index's manifests name
export function collectIndexArtifactIDs(index: Readonly<OciIndex>): string[] {
  return index.manifests.flatMap((entry) => {
    const id = entry.annotations[ANNOTATION_ARTIFACT_ID];

    return id === undefined ? [] : [id];
  });
}
