import type { ImpClient } from '@impz/client';
import { ImpdCallError } from './impd-call-error';
import { readIfPresent } from './read-if-present';

// impd refuses to delete an image that an imp or an alias uses, with CONFLICT.
export async function removeImage(client: ImpClient, name: string): Promise<void> {
  try {
    await readIfPresent('images.delete', () => client.images.delete({ name }));
  } catch (error) {
    if (error instanceof ImpdCallError && error.code === 'CONFLICT') {
      throw new Error(
        `impd refused to delete image ${name} with CONFLICT: an imp or an alias still uses it. Move the alias or destroy the imp, then apply again`,
        { cause: error },
      );
    }

    throw error;
  }
}
