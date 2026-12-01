import type { Endpoints } from '@wringer/core';
import { createRunClient } from './create-run-client.ts';

export async function listImages(endpoints: Endpoints): Promise<{
  readonly images: readonly { readonly name: string; readonly arch: string }[];
}> {
  const client = await createRunClient(endpoints);
  const images = await client.images.list();

  return { images: images.map((image) => ({ name: image.name, arch: image.arch })) };
}
