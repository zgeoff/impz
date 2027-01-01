import type { Refused } from '../../core/tables/refused';
import { buildImageConflict } from './build-image-conflict';
import type { ImageRecord } from './types';

// Refuses to put a template in the place of an image, or an image in the place of a template.
export function checkSameSource(
  name: string,
  existing: Readonly<Pick<ImageRecord, 'source'>> | undefined,
  source: ImageRecord['source'],
): Refused | null {
  if (existing === undefined || existing.source === source) {
    return null;
  }

  const reason =
    existing.source === 'imp'
      ? 'a template; make it again from an imp, or pick another name'
      : 'a docker image; give the template a name of its own';

  return buildImageConflict(name, `image ${name} is ${reason}`);
}
