import invariant from 'tiny-invariant';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readArtifact } from '../../vm/storage/artifacts/read-artifact';
import type {
  Artifact,
  ArtifactService,
  CreateArtifactRequest,
} from '../../vm/storage/artifacts/types';

interface DeclaredPartsDeps {
  readonly db: ImpDatabase;
  readonly artifacts: Pick<ArtifactService, 'createArtifact'>;
}

// A held checkpoint of the disk of imp-a, which the caller seeds first, whose row declares these
// parts although the backend holds files for the disk alone.
export async function seedDeclaredParts(
  deps: Readonly<DeclaredPartsDeps>,
  parts: readonly string[],
  input: Partial<CreateArtifactRequest> = {},
): Promise<Artifact> {
  const created = await deps.artifacts.createArtifact({
    kind: 'checkpoint',
    origin: { impId: 'imp-a' },
    source: { kind: 'imp-disk', impId: 'imp-a' },
    holder: 'imp:imp-a',
    ...input,
  });

  invariant(created.kind === 'created', 'the create was refused');

  await deps.db
    .updateTable('artifacts')
    .set({ parts: JSON.stringify(parts) })
    .where('id', '=', created.artifact.id)
    .execute();

  const artifact = await readArtifact(deps.db, created.artifact.id);

  invariant(artifact !== undefined, 'the artifact is gone');

  return artifact;
}
