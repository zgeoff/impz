import type { ReconcilerDefinition } from '@impz/durable';
import invariant from 'tiny-invariant';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { readArtifact } from '../../vm/storage/artifacts/read-artifact';
import type {
  Artifact,
  ArtifactService,
  CreateArtifactRequest,
} from '../../vm/storage/artifacts/types';

interface RemovingArtifactDeps {
  readonly db: ImpDatabase;
  readonly artifacts: Pick<ArtifactService, 'createArtifact' | 'releaseArtifact'>;

  // retention on a disk that refuses each removal, so the row stays `removing`
  readonly retention: ReconcilerDefinition<ImpTransaction>;
  readonly reconcilerContext: Parameters<ReconcilerDefinition<ImpTransaction>['reconcile']>[0];
}

// An image of the disk of imp-a, which the caller seeds first. The seed creates it, releases its
// only hold, and lets retention mark it.
export async function seedRemovingArtifact(
  deps: Readonly<RemovingArtifactDeps>,
  input: Partial<CreateArtifactRequest> = {},
): Promise<Artifact> {
  const created = await deps.artifacts.createArtifact({
    kind: 'image',
    origin: null,
    source: { kind: 'imp-disk', impId: 'imp-a' },
    ...input,
    holder: 'pin:removing',
  });

  invariant(created.kind === 'created', 'the create was refused');

  await deps.artifacts.releaseArtifact(created.artifact.id, { holder: 'pin:removing' });

  // the refused removal makes the pass reject, after it marked the row
  await deps.retention.reconcile(deps.reconcilerContext).catch(() => null);

  const artifact = await readArtifact(deps.db, created.artifact.id);

  invariant(artifact?.state === 'removing', 'retention did not mark the artifact');

  return artifact;
}
