import invariant from 'tiny-invariant';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { buildSleepTag } from '../../vm/sleep/build-sleep-tag';
import { readHeldArtifacts } from '../../vm/storage/artifacts/read-held-artifacts';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import { seedImpFact } from '../platform/seed-imp-fact';

interface RestoredSleepDeps {
  readonly db: ImpDatabase;
  readonly artifacts: Pick<ArtifactService, 'holdArtifact' | 'releaseArtifact'>;
}

// Puts the rows of a running imp that woke from its memory back to the sleep before that wake, as a
// database restored from a copy of that time has them. The files stay as the wake left them.
export async function seedRestoredSleep(
  deps: Readonly<RestoredSleepDeps>,
  impId: string,
): Promise<void> {
  const holds = await readHeldArtifacts(deps.db, `imp:${impId}`, 'sleep');

  const memory = holds.at(-1);

  if (memory === undefined) {
    throw new Error(`${impId} woke from no memory`);
  }

  await deps.artifacts.holdArtifact(memory.id, { tag: buildSleepTag(impId) });
  await deps.artifacts.releaseArtifact(memory.id, { holder: `imp:${impId}` });

  const running = await readImpById(deps.db, impId);

  invariant(typeof running?.vmId === 'string');

  await seedImpFact(deps.db, impId, {
    kind: 'sleeping',
    vmID: running.vmId,
    detail: {},
    sleptAt: new Date(memory.createdAt),
  });
}
