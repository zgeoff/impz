import type { Changed, Image } from '@impz/api';
import type { CallOptions } from '../types';
import { waitForChangeEnd } from './wait-for-change-end';
import type { ChangeWaitOptions } from './wait-for-change-end';

interface TemplateWaitOptions extends ChangeWaitOptions {
  readonly name: string;
}

type TemplateClient = Parameters<typeof waitForChangeEnd>[0] & {
  readonly images: {
    readonly list: (
      input?: Readonly<Record<string, never>>,
      options?: CallOptions,
    ) => Promise<Image[]>;
  };
};

// Waits for the end of a template that impd answered, and returns the image that has its name by
// then. Throws as `waitForChangeEnd` does when impd could not make it.
export async function waitForTemplate(
  client: TemplateClient,
  changed: Changed<Image>,
  options: TemplateWaitOptions,
): Promise<Image> {
  if (changed.result !== null) {
    return changed.result;
  }

  await waitForChangeEnd(client, changed, options);

  const callOptions = options.signal === undefined ? {} : { signal: options.signal };

  const images = await client.images.list({}, callOptions);

  const made = images.find((image) => image.name === options.name && image.source === 'imp');

  if (made === undefined) {
    throw new Error('the template was made, but is gone again');
  }

  return made;
}
