import type { Image } from '@impz/api';
import type { ImpClient } from '@impz/client';
import { callImpd } from './call-impd';

type AddInput = Parameters<ImpClient['images']['addStream']>[0];

// Adds an image from an OCI ref, or copies an imp's disk into one, and waits for the image event
// that ends the stream. A stream that throws or ends without it fails the operation.
export async function readImageStream(client: ImpClient, input: AddInput): Promise<Image> {
  const image = await callImpd('images.addStream', async () => {
    const events = await client.images.addStream(input);

    for await (const event of events) {
      if (event.type === 'image') {
        return event.image;
      }
    }

    return null;
  });

  if (image === null) {
    throw new Error('impd ended the stream of images.addStream before it answered the image');
  }

  return image;
}
