import { getErrorMessage } from '@impz/shared';
import type { Config } from '../config';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import type { ImpdStorage } from './create-impd-storage';

export async function setupDefaultImage(
  config: Config,
  images: Readonly<ImpdStorage['images']>,
): Promise<void> {
  try {
    await images.addDefaultImage();

    if (!(await probeDefaultImageName(config, images))) {
      getImpdLogger('image').warning(
        'no image named {defaultImage} (IMP_DEFAULT_IMAGE); impz create uses ubuntu until `impz images add <ref> --name {defaultImage}` adds it',
        { defaultImage: config.defaultImage },
      );
    }
  } catch (error) {
    getImpdLogger('image').error('could not add the default image: {error}', {
      error: getErrorMessage(error),
    });
  }
}

// findDefaultImage reads without bumping an image's last use, and falls back to ubuntu, so the
// image it finds counts only when it holds the configured name itself or as an alias.
async function probeDefaultImageName(
  config: Config,
  images: Readonly<ImpdStorage['images']>,
): Promise<boolean> {
  const found = await images.findDefaultImage();

  if (found === undefined) {
    return false;
  }

  if (found.name === config.defaultImage) {
    return true;
  }

  const aliases = await images.listImageAliases([found.name]);

  return aliases.get(found.name)?.includes(config.defaultImage) ?? false;
}
