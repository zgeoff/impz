import type { ArtifactRefusal } from './types';

// Retention marks a row only when it has no holder and no tag, and a hold writes in a transaction,
// so a hold that finds the row `ready` lands before the mark.
export function pickHoldRefusal(
  artifactId: string,
  artifact: Readonly<{ state: 'ready' | 'removing' }> | undefined,
): ArtifactRefusal | null {
  if (artifact === undefined) {
    return { code: 'ARTIFACT_MISSING', artifactId };
  }

  return artifact.state === 'removing' ? { code: 'ARTIFACT_REMOVING', artifactId } : null;
}
