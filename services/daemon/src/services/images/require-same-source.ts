import { buildImageConflict } from './build-image-conflict';
import type { ImageRecord } from './types';

// Refuses to put a template in the place of an image, or an image in the place of a template.
export function requireSameSource(
  name: string,
  existing: Readonly<Pick<ImageRecord, 'source'>> | undefined,
  source: ImageRecord['source'],
): void {
  if (existing === undefined || existing.source === source) {
    return;
  }

  const reason =
    existing.source === 'imp'
      ? 'a template; make it again from an imp, or pick another name'
      : 'a docker image; give the template a name of its own';

  throw buildImageConflict(name, `image ${name} is ${reason}`);
}
