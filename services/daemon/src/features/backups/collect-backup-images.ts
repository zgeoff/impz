import type { BackupImp } from './read-backup-imp';
import type { BackupImage } from './read-backup-manifest';

interface ImageUser {
  readonly imp: Pick<BackupImp, 'image'>;

  // the IDs of the files that the run holds for this imp
  readonly held: ReadonlySet<string>;
}

// Every image that has a name, and then each one that has lost its name and is still the image of an
// imp in the backup. An image with no name goes by the ID of its files.
export function collectBackupImages(
  named: readonly BackupImage[],
  users: readonly ImageUser[],
): BackupImage[] {
  const images = [...named];

  for (const user of users) {
    const image = user.imp.image;

    if (
      image !== undefined &&
      user.held.has(image.id) &&
      !images.some((each) => each.id === image.id)
    ) {
      images.push({ ...image, name: image.id });
    }
  }

  return images;
}
