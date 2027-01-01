import { removeHold } from '../../core/files/artifacts/remove-hold';
import type { ArtifactService, CreateArtifactRequest } from '../../core/files/artifacts/types';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { writeImageName } from '../../services/images/storage/write-image-name';

interface NamedImageArtifactDeps {
  readonly db: ImpDatabase;
  readonly artifacts: Pick<ArtifactService, 'createArtifact'>;
}

interface NamedImageArtifact {
  readonly name: string;

  // null gives the name the ref of the files
  readonly ref: string | null;
  readonly files: Readonly<Omit<CreateArtifactRequest, 'holder' | 'tag'>>;

  // runs in the transaction that writes the name, and throws to refuse it
  readonly check?: (trx: ImpTransaction) => Promise<void>;
}

const HOLDER = 'operation:test-image';

// Makes an artifact that only an image's name holds.
export async function createNamedImageArtifact(
  deps: NamedImageArtifactDeps,
  image: NamedImageArtifact,
): ReturnType<ArtifactService['createArtifact']> {
  const result = await deps.artifacts.createArtifact({ ...image.files, holder: HOLDER });

  if (result.kind === 'refused') {
    return result;
  }

  const id = result.artifact.id;

  try {
    await deps.db.transaction().execute(async (trx) => {
      await image.check?.(trx);

      await writeImageName(trx, id, image.name, { ref: image.ref, atMs: deps.db.log.now() });
      await removeHold(trx, id, { holder: HOLDER });
    });
  } catch (error) {
    await deps.db.transaction().execute((trx) => removeHold(trx, id, { holder: HOLDER }));

    throw error;
  }

  return result;
}
