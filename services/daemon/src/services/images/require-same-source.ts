import type { ImageRecord } from '../../platform/db/image-record';
import { buildConflictError } from '../../platform/errors/build-not-found-error';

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

  throw buildConflictError('image', name, `image ${name} is ${reason}`);
}
