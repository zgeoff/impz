import type { ArtifactHolder } from './types';

// a known kind, a colon, and a name with no control character in it
const HOLDER_PATTERN = /^(?:imp|artifact|pin|operation|set):\P{Cc}+$/u;

export function isArtifactHolder(value: string): value is ArtifactHolder {
  return HOLDER_PATTERN.test(value);
}
