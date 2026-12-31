import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import invariant from 'tiny-invariant';
import type { ArtifactService } from '../../core/files/artifacts/types';
import { buildSleepTag } from '../../core/files/build-sleep-tag';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { runArtifactRetention } from './run-artifact-retention';

interface LegacySleepDeps {
  readonly db: ImpDatabase;
  readonly artifacts: Pick<ArtifactService, 'readTagged' | 'releaseArtifact'>;
  readonly storage: Pick<StorageBackend, 'resolveImpPaths' | 'openPart' | 'removeArtifact'>;
}

// The sleep memory of an imp as an older impd left it: its files and a marker in the imp's
// snapshot folder, and no artifact. No code makes this state any more, so the seed carries the
// imp's sleep artifact over to that layout, then lets retention take the artifact.
export async function seedLegacySleepFolder(
  deps: Readonly<LegacySleepDeps>,
  impId: string,
  marker: 'meta.json' | 'meta.json.loading' = 'meta.json',
): Promise<void> {
  const tagged = await deps.artifacts.readTagged(buildSleepTag(impId));

  invariant(tagged, `${impId} sleeps on no memory`);

  const paths = deps.storage.resolveImpPaths(impId);

  mkdirSync(paths.snapshotDir, { recursive: true });

  for (const part of ['vmstate', 'mem'] as const) {
    const from = await deps.storage.openPart(tagged.storageKey, part);

    copyFileSync(from, `${paths.snapshotDir}/${basename(from)}`);
  }

  writeFileSync(`${paths.snapshotDir}/${marker}`, JSON.stringify(tagged.meta));

  await deps.artifacts.releaseArtifact(tagged.id, { tag: buildSleepTag(impId) });

  await runArtifactRetention(deps);
}
