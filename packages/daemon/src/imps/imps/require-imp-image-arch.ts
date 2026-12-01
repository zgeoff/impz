import { requireGuestArch } from '../../platform/arch/require-guest-arch';
import { readImageById } from '../../platform/db/create-image';
import type { ImpContext } from './imp-context';
import type { LockedImp } from './imp-lock';

export async function requireImpImageArch(
  context: Pick<ImpContext, 'db' | 'config'>,
  imp: Pick<LockedImp, 'imageId' | 'name'>,
): Promise<void> {
  const image = await readImageById(context.db, imp.imageId);

  if (image !== undefined) {
    requireGuestArch(
      `the image of imp ${imp.name}, ${image.name}`,
      image.arch,
      context.config.guestArch,
    );
  }
}
