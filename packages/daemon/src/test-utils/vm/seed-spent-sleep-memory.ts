import { buildSleepTag } from '../../vm/sleep/create-sleep-memory';
import type { ArtifactService } from '../../vm/storage/artifacts/types';

// Takes the `sleep` tag off the memory that the imp sleeps on and holds it for the imp, as a wake
// that resumed from it does, so no later wake loads it.
export async function seedSpentSleepMemory(
  deps: Readonly<{
    artifacts: Pick<ArtifactService, 'readTagged' | 'holdArtifact' | 'releaseArtifact'>;
  }>,
  impId: string,
): Promise<void> {
  const tagged = await deps.artifacts.readTagged(buildSleepTag(impId));

  if (tagged === undefined) {
    throw new Error(`${impId} sleeps on no memory`);
  }

  await deps.artifacts.holdArtifact(tagged.id, { holder: `imp:${impId}` });
  await deps.artifacts.releaseArtifact(tagged.id, { tag: buildSleepTag(impId) });
}
