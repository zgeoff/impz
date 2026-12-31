import type { BadArtifact } from '@impz/api';
import type { PartState } from '../../../vm/storage/storage-backend';
import type { ArtifactKind } from './types';

const MAX_BAD_ARTIFACTS = 50;

export interface CheckedArtifact {
  readonly id: string;
  readonly kind: ArtifactKind;
  readonly origin: { readonly impId: string } | null;

  // the state of the disk part, or null for a row that lists no disk
  readonly disk: PartState | null;
}

export interface BadCandidate {
  readonly id: string;
  readonly kind: BadArtifact['kind'];
  readonly origin: { readonly impId: string } | null;
  readonly problem: 'missing' | 'unreadable';
}

// Takes the artifacts oldest first. Local capture kinds contribute to the total but stay out
// of the public kind enum. List at most 50 artifacts with a public kind.
export function collectBadArtifacts(checked: readonly CheckedArtifact[]): {
  readonly bad: readonly BadCandidate[];
  readonly badCount: number;
} {
  const bad: BadCandidate[] = [];
  let badCount = 0;

  for (const artifact of checked) {
    if (artifact.disk !== 'missing' && artifact.disk !== 'unreadable') {
      continue;
    }

    badCount += 1;

    if (
      artifact.kind !== 'backup' &&
      artifact.kind !== 'watchdog' &&
      bad.length < MAX_BAD_ARTIFACTS
    ) {
      bad.push({
        id: artifact.id,
        kind: artifact.kind,
        origin: artifact.origin,
        problem: artifact.disk,
      });
    }
  }

  return { bad, badCount };
}
