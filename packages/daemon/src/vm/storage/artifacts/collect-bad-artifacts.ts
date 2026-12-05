import type { PartState } from '../storage-backend';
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
  readonly kind: ArtifactKind;
  readonly origin: { readonly impId: string } | null;
  readonly problem: 'missing' | 'unreadable';
}

// Takes the artifacts oldest first, and keeps the first 50 bad ones with a count of them all.
export function collectBadArtifacts(checked: readonly CheckedArtifact[]): {
  readonly bad: readonly BadCandidate[];
  readonly badCount: number;
} {
  const all: BadCandidate[] = [];

  for (const artifact of checked) {
    if (artifact.disk === 'missing' || artifact.disk === 'unreadable') {
      all.push({
        id: artifact.id,
        kind: artifact.kind,
        origin: artifact.origin,
        problem: artifact.disk,
      });
    }
  }

  return { bad: all.slice(0, MAX_BAD_ARTIFACTS), badCount: all.length };
}
