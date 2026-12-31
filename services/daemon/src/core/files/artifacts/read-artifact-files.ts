import type { ArtifactFiles } from '@impz/api';
import type { ImpQueries } from '../../../platform/db/open-database';
import type { StorageBackend } from '../../../vm/storage/storage-backend';
import { collectBadArtifacts } from './collect-bad-artifacts';
import type { BadCandidate, CheckedArtifact } from './collect-bad-artifacts';
import { toArtifact } from './to-artifact';

interface ArtifactFilesDeps {
  readonly db: ImpQueries;
  readonly storage: Pick<StorageBackend, 'readPartState'>;
}

// Reads every ready row and stats its disk file. It writes nothing, and skips a row that is
// `removing`, whose files the retention is taking away.
export async function readArtifactFiles(deps: Readonly<ArtifactFilesDeps>): Promise<ArtifactFiles> {
  const rows = await deps.db
    .selectFrom('artifacts')
    .selectAll()
    .where('state', '=', 'ready')
    .orderBy('created_at')
    .orderBy('id')
    .execute();

  const artifacts = rows.map((row) => toArtifact(row));

  const checked = await Promise.all(
    artifacts.map(async (artifact) => ({
      id: artifact.id,
      kind: artifact.kind,
      origin: artifact.origin,
      disk: artifact.parts.includes('disk')
        ? await deps.storage.readPartState(artifact.storageKey, 'disk')
        : null,
    })),
  );

  const confirmed = await dropLeftReady(deps.db, checked);

  const collected = collectBadArtifacts(confirmed);

  const names = await readNames(deps.db, collected.bad);

  return {
    bad: collected.bad.map((candidate) => ({
      id: candidate.id,
      kind: candidate.kind,
      name: names.get(candidate.id) ?? null,
      parts: [{ part: 'disk', problem: candidate.problem }],
    })),
    badCount: collected.badCount,
  };
}

// Retention can mark a row `removing` and delete its files between the read of the ready rows and
// the stats, which then report the files missing. Re-reading which suspects are still ready drops
// those rows, and a row that is still ready after its stat has not been removed.
async function dropLeftReady(
  db: ImpQueries,
  checked: readonly CheckedArtifact[],
): Promise<readonly CheckedArtifact[]> {
  const suspects = checked.filter(
    (artifact) => artifact.disk === 'missing' || artifact.disk === 'unreadable',
  );

  if (suspects.length === 0) {
    return checked;
  }

  // every ready id, not an `in` list of the suspects, which past SQLite's variable limit fails
  const stillReady = await db
    .selectFrom('artifacts')
    .select('id')
    .where('state', '=', 'ready')
    .execute();

  const readyIDs = new Set(stillReady.map((row) => row.id));

  return checked.filter(
    (artifact) =>
      artifact.disk === 'present' || artifact.disk === null || readyIDs.has(artifact.id),
  );
}

// The first name of an image or a template, and a checkpoint's label.
async function readNames(
  db: ImpQueries,
  bad: readonly BadCandidate[],
): Promise<ReadonlyMap<string, string>> {
  const named = bad.filter(
    (candidate) => candidate.kind !== 'sleep' && candidate.kind !== 'boot-template',
  );

  if (named.length === 0) {
    return new Map();
  }

  const labels = await db
    .selectFrom('file_holds')
    .select(['artifact_id', 'label'])
    .where(
      'artifact_id',
      'in',
      named.map((candidate) => candidate.id),
    )
    .where('label', 'is not', null)
    .orderBy('label', 'desc')
    .execute();

  return new Map(labels.map((entry) => [entry.artifact_id, entry.label ?? '']));
}
