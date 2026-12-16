import { buildConflictError } from '../../platform/errors/build-not-found-error';
import type { ArtifactRefusal } from '../../vm/storage/artifacts/types';

// The refusal of an artifact write for an image name, as the error the API has always answered.
export function throwImageRefusal(refusal: ArtifactRefusal, name: string): never {
  if (refusal.code === 'ARTIFACT_TAG_TAKEN') {
    throw buildConflictError(
      'image',
      name,
      `image name ${name} is held by an alias; remove the alias first`,
    );
  }

  throw new Error(`the image ${name} was refused: ${refusal.code}`);
}
