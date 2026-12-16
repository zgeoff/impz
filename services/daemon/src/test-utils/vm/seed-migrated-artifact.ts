import invariant from 'tiny-invariant';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readArtifact } from '../../vm/storage/artifacts/read-artifact';
import type {
  Artifact,
  ArtifactService,
  CreateArtifactRequest,
} from '../../vm/storage/artifacts/types';

interface MigratedArtifactDeps {
  readonly db: ImpDatabase;
  readonly artifacts: Pick<ArtifactService, 'createArtifact'>;
}

// An image of the disk of imp-a, which the caller seeds first. A migrated artifact is a state no
// code makes yet: the seal leaves it alone until something waits for its digest, so the seed makes
// an artifact and sets that flag itself.
export async function seedMigratedArtifact(
  deps: Readonly<MigratedArtifactDeps>,
  input: Partial<CreateArtifactRequest> = {},
): Promise<Artifact> {
  const created = await deps.artifacts.createArtifact({
    kind: 'image',
    origin: null,
    source: { kind: 'imp-disk', impId: 'imp-a' },
    holder: 'pin:migrated',
    ...input,
  });

  invariant(created.kind === 'created', 'the create was refused');

  await deps.db
    .updateTable('artifacts')
    .set({ seal_deferred: 1 })
    .where('id', '=', created.artifact.id)
    .execute();

  const artifact = await readArtifact(deps.db, created.artifact.id);

  invariant(artifact !== undefined, 'the artifact is gone');

  return artifact;
}
