import { requireGuestArch } from '../../platform/arch/require-guest-arch';
import { readImageByDigest } from '../../platform/db/create-image';
import type { ImpContext } from './imp-context';
import type { LockedImp } from './imp-lock';

// The imp's disk came from the image of its own digest. The image row its id names may since
// have moved to another digest, and then says nothing about this disk.
export async function requireImpImageArch(
  context: Pick<ImpContext, 'db' | 'config'>,
  imp: Pick<LockedImp, 'imageDigest' | 'name'>,
): Promise<void> {
  const image = await readImageByDigest(context.db, [imp.imageDigest]);

  if (image !== undefined) {
    requireGuestArch(
      `the image of imp ${imp.name}, ${image.name}`,
      image.arch,
      context.config.guestArch,
    );
  }
}
