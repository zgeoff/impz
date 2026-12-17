import type { ImpDatabase } from '../../platform/db/open-database';
import type { ArtifactService } from '../../vm/storage/artifacts/types';

// The ids of the artifacts that a move's fetch holds, which is none until it has stored one
export async function readFetchedSetHeld(
  db: ImpDatabase,
  ticketId: string,
): Promise<readonly string[]> {
  const held = await db
    .selectFrom('artifact_holders')
    .select('artifact_id')
    .where('holder', '=', toFetchHolder(ticketId))
    .execute();

  return held.map((row) => row.artifact_id);
}

// Whether a move's fetch may hold a copy. A read that fails says yes, so the room stays and the
// abort still goes out.
export async function readIsCopyHeld(db: ImpDatabase, ticketId: string): Promise<boolean> {
  const held = await readFetchedSetHeld(db, ticketId).catch(() => null);

  return held?.length !== 0;
}

// Drops the holds that a move's fetch took on each artifact it fetched, so retention may take any
// artifact that no imp holds
export async function releaseFetchedSet(
  deps: Readonly<{
    db: ImpDatabase;
    artifacts: Pick<ArtifactService, 'releaseArtifact'>;
  }>,
  ticketId: string,
): Promise<void> {
  const holder = toFetchHolder(ticketId);

  const held = await readFetchedSetHeld(deps.db, ticketId);

  for (const artifactId of held) {
    await deps.artifacts.releaseArtifact(artifactId, { holder });
  }
}

function toFetchHolder(ticketId: string): `set:move-receive/${string}` {
  return `set:move-receive/${ticketId}`;
}
