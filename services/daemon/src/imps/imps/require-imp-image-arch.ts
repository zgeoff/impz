import type { HeldRecord } from '../../core/turns/types';
import { requireGuestArch } from '../../platform/arch/require-guest-arch';
import { readImageArtifact } from '../../platform/db/create-image';
import type { ImpContext } from './imp-context';

// The imp's disk came from the artifact its record names. The image a name points at may since
// have moved to another artifact, and then says nothing about this disk. An imp that names none
// has no architecture to check.
export async function requireImpImageArch(
  context: Pick<ImpContext, 'db' | 'config'>,
  imp: Pick<HeldRecord, 'imageArtifactId' | 'imageName' | 'name'>,
): Promise<void> {
  if (imp.imageArtifactId === null) {
    return;
  }

  const image = await readImageArtifact(context.db, imp.imageArtifactId);

  if (image !== undefined) {
    requireGuestArch(
      `the image of imp ${imp.name}, ${imp.imageName ?? image.ref}`,
      image.arch,
      context.config.guestArch,
    );
  }
}
