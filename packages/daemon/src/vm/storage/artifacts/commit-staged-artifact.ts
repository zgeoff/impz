import { statSync } from 'node:fs';
import type { ImpDatabase } from '../../../platform/db/open-database';
import { withImpTransaction } from '../../../platform/db/with-imp-transaction';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import type { StorageBackend } from '../storage-backend';
import { readArtifact } from './read-artifact';
import { removeHold } from './remove-hold';
import type {
  Artifact,
  ArtifactHolder,
  ArtifactKind,
  CommitStagedRequest,
  HoldArtifactResult,
} from './types';
import { writeHolder } from './write-holder';
import { writeTag } from './write-tag';

interface CommitStagedDeps {
  readonly db: ImpDatabase;
  readonly storage: Pick<StorageBackend, 'renameArtifact' | 'openPart'>;
  readonly now: () => number;
}

// Names the files that a caller staged, with no copy: the staged folder becomes the artifact's, and
// one transaction of its own writes the row with its tag and holders. The artifact's ID comes from
// the operation's, so a rerun after a cut finds the artifact that the first run made.
export async function commitStagedArtifact(
  deps: Readonly<CommitStagedDeps>,
  request: Readonly<CommitStagedRequest>,
): Promise<Artifact> {
  const artifactId = `${request.kind === 'sleep' ? 'sl' : 'bt'}-${request.operationId}`;

  const existing = await readArtifact(deps.db, artifactId);

  if (existing !== undefined) {
    return existing;
  }

  await deps.storage.renameArtifact(request.stageKey, artifactId);

  let sizeBytes = 0;

  for (const part of request.parts) {
    const file = await deps.storage.openPart(artifactId, part);

    sizeBytes += statSync(file).blocks * 512;
  }

  const at = deps.now();

  await withImpTransaction(deps.db, async (trx) => {
    await trx
      .insertInto('artifacts')
      .values({
        id: artifactId,
        kind: request.kind,
        origin_imp_id: request.origin?.impId ?? null,
        parent_id: null,
        storage_key: artifactId,
        digest: null,
        seal_error: null,
        source_digest: null,
        state: 'ready',
        parts: JSON.stringify(request.parts),
        meta: JSON.stringify(request.meta),
        size_bytes: sizeBytes,
        created_at: at,
        last_used_at: at,
      })
      .execute();

    const written = await writeTagOrHolder(trx, artifactId, request);

    requireHeld(written);

    for (const release of request.releases ?? []) {
      await removeHold(trx, release.artifactId, { holder: release.holder });
    }

    for (const release of request.releaseKinds ?? []) {
      await removeHoldsOfKind(trx, release.kind, release.holder);
    }
  });

  const committed = await readArtifact(deps.db, artifactId);

  if (committed === undefined) {
    throw new Error(`artifact ${artifactId} was committed and is gone`);
  }

  getImpdLogger('artifact').info('committed {kind} artifact {artifactId}', {
    kind: request.kind,
    artifactId,
  });

  return committed;
}

async function writeTagOrHolder(
  trx: Parameters<typeof writeTag>[0],
  artifactId: string,
  request: Readonly<CommitStagedRequest>,
): Promise<HoldArtifactResult> {
  if (request.tag !== undefined) {
    const tagged = await writeTag(trx, artifactId, request.tag);

    if (tagged.kind === 'refused') {
      return tagged;
    }
  }

  return request.holder === undefined
    ? { kind: 'held' }
    : writeHolder(trx, artifactId, request.holder);
}

function requireHeld(result: HoldArtifactResult): void {
  if (result.kind === 'refused') {
    throw new Error(`the hold was refused: ${result.refusal.code}`);
  }
}

async function removeHoldsOfKind(
  trx: Parameters<typeof writeTag>[0],
  kind: ArtifactKind,
  holder: ArtifactHolder,
): Promise<void> {
  await trx
    .deleteFrom('artifact_holders')
    .where('holder', '=', holder)
    .where('artifact_id', 'in', trx.selectFrom('artifacts').select('id').where('kind', '=', kind))
    .execute();
}
