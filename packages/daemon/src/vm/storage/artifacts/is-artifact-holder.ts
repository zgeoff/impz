import type { ArtifactHolder } from './types';

// the shape that the artifact_holders table checks: a known kind, a colon, and a name
const HOLDER_PATTERN = /^(?:imp|artifact|pin|operation|set):[\s\S]+$/u;

export function isArtifactHolder(value: string): value is ArtifactHolder {
  return HOLDER_PATTERN.test(value);
}
