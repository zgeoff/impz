import { getErrorMessage } from '@impz/shared';
import type { Config } from '../config';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import type { ImpdImages } from './types';

export async function setupDefaultImage(
  config: Config,
  images: Readonly<ImpdImages['images']>,
): Promise<void> {
  try {
    const refused = await images.addDefaultImage();

    if (refused !== null) {
      logFailure(refused.message);

      return;
    }

    if (!(await probeDefaultImageName(config, images))) {
      getImpdLogger('image').warning(
        'no image named {defaultImage} (IMP_DEFAULT_IMAGE); impz create uses ubuntu until `impz images add <ref> --name {defaultImage}` adds it',
        { defaultImage: config.defaultImage },
      );
    }
  } catch (error) {
    logFailure(getErrorMessage(error));
  }
}

function logFailure(error: string): void {
  getImpdLogger('image').error('could not add the default image: {error}', { error });
}

// findDefaultImage reads without bumping an image's last use, and falls back to ubuntu, so the
// image it finds counts only when it holds the configured name itself or as an alias.
async function probeDefaultImageName(
  config: Config,
  images: Readonly<ImpdImages['images']>,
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
