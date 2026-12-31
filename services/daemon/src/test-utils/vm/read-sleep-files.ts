import { runCommand } from '@impz/process-bun';
import type { ArtifactService } from '../../core/files/artifacts/types';
import { createSleepMemory } from '../../core/life/saved-memory/create-sleep-memory';
import { createDiskDriver } from '../../drivers/disk/create-disk-driver';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { StorageBackend } from '../../vm/storage/storage-backend';

interface ReadMemoryDeps {
  readonly db: ImpDatabase;
  readonly artifacts: Pick<ArtifactService, 'readTagged' | 'holdArtifact' | 'releaseArtifact'>;
  readonly storage: StorageBackend;
}

// the memory files that the imp sleeps on, or that its running guest woke from
export async function readSleepFiles(
  deps: Readonly<ReadMemoryDeps>,
  impId: string,
): Promise<{ readonly vmstate: string; readonly memFile: string } | null> {
  const record = await createSleepMemory({
    ...deps,
    disk: createDiskDriver(deps.storage, runCommand),
  }).readLoaded(impId);

  return record === null ? null : { vmstate: record.vmstate, memFile: record.memFile };
}
