import type { ImpDatabase } from '../../platform/db/open-database';
import { createSleepMemory } from '../../vm/sleep/create-sleep-memory';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import type { StorageBackend } from '../../vm/storage/storage-backend';

interface ReadMemoryDeps {
  readonly db: ImpDatabase;
  readonly artifacts: Pick<ArtifactService, 'readTagged' | 'holdArtifact' | 'releaseArtifact'>;
  readonly storage: Pick<StorageBackend, 'openPart'>;
}

// the memory files that the imp sleeps on, or that its running guest woke from
export async function readSleepFiles(
  deps: Readonly<ReadMemoryDeps>,
  impId: string,
): Promise<{ readonly vmstate: string; readonly memFile: string } | null> {
  const record = await createSleepMemory(deps).readLoaded(impId);

  return record === null ? null : { vmstate: record.vmstate, memFile: record.memFile };
}
