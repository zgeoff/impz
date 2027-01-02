import { checkGuestArch } from '../../create/check-guest-arch';
import { RefusalError } from '../../errors/refusal-error';
import type { HeldRecord } from '../../turns/types';
import type { StartDependencies } from './types';

// The imp's disk came from the artifact its record names. The image a name points at may since
// have moved to another artifact, and then says nothing about this disk. An imp that names none
// has no architecture to check.
export async function requireImpImageArch(
  context: Readonly<{
    readImage: StartDependencies['readImage'];
    config: Pick<StartDependencies['config'], 'guestArch'>;
  }>,
  imp: Pick<HeldRecord, 'imageArtifactId' | 'imageName' | 'name'>,
): Promise<void> {
  if (imp.imageArtifactId === null) {
    return;
  }

  const image = await context.readImage(imp.imageArtifactId);

  const refused =
    image === undefined
      ? null
      : checkGuestArch(
          `the image of imp ${imp.name}, ${imp.imageName ?? image.ref}`,
          image.arch,
          context.config.guestArch,
        );

  if (refused !== null) {
    throw new RefusalError(refused);
  }
}
