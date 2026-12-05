import type { ArtifactFiles } from '@impz/api';
import type { ImpQueries } from '../../../platform/db/open-database';
import type { StorageBackend } from '../storage-backend';
import { collectBadArtifacts } from './collect-bad-artifacts';
import type { BadCandidate } from './collect-bad-artifacts';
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

  const collected = collectBadArtifacts(checked);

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

// An image's or template's name tag, which is never an alias, and a checkpoint's label in its
// imp's scope.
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

  const tags = await db
    .selectFrom('artifact_tags')
    .select(['artifact_id', 'scope', 'name'])
    .where(
      'artifact_id',
      'in',
      named.map((candidate) => candidate.id),
    )
    .where('alias_of', 'is', null)
    .orderBy('name')
    .execute();

  const names = new Map<string, string>();

  for (const candidate of named) {
    const scope =
      candidate.kind === 'checkpoint' ? `imp:${candidate.origin?.impId ?? ''}` : 'images';

    const tag = tags.find((entry) => entry.artifact_id === candidate.id && entry.scope === scope);

    if (tag !== undefined) {
      names.set(candidate.id, tag.name);
    }
  }

  return names;
}
