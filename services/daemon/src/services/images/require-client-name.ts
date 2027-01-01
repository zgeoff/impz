import { NameSchema } from '@impz/api';
import { BUILDER_IMAGE } from './constants';
import { ImageError } from './image-error';

export function requireClientName(name: string): string {
  const clientName = NameSchema.parse(name);

  if (clientName === BUILDER_IMAGE) {
    throw new ImageError('BAD_REQUEST', {
      message: `the image name ${BUILDER_IMAGE} is impd's, for its image builders; pick another`,
    });
  }

  return clientName;
}
