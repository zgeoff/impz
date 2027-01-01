import { NameSchema } from '@impz/api';
import invariant from 'tiny-invariant';
import type { FilesID } from '../../core/tables/types';
import { buildImageConflict } from './build-image-conflict';
import { BUILDER_IMAGE } from './constants';
import { ImageError } from './image-error';
import { requireSameSource } from './require-same-source';
import type { ImagePublishing, ImageRecord, NewImage } from './types';

interface UnpublishedImageFiles<Holder extends string> {
  readonly id: FilesID;
  readonly holder: Holder;
}

interface PublishContext {
  readonly atMs: number;
  readonly hostArch: NewImage['arch'];
}

export async function writePublishedImage<Holder extends string>(
  store: Readonly<ImagePublishing<Holder>>,
  files: Readonly<UnpublishedImageFiles<Holder>>,
  image: Readonly<NewImage>,
  context: Readonly<PublishContext>,
): Promise<ImageRecord> {
  const id = files.id;
  const kind = image.sourceImpID === undefined ? 'image' : 'template';
  const source = image.sourceImpID === undefined ? 'oci' : 'imp';

  if (
    !NameSchema.safeParse(image.name).success ||
    (image.name === BUILDER_IMAGE && image.isBuilder !== true)
  ) {
    throw new ImageError('BAD_REQUEST', {
      message: `Image name ${image.name} is invalid or reserved.`,
    });
  }

  if (image.arch !== context.hostArch) {
    throw new ImageError('WRONG_ARCH', {
      message: `Image ${image.name} is ${image.arch}, but this host is ${context.hostArch}.`,
    });
  }

  const pending = await store.readUnpublished({ ...files, kind });

  if (pending === undefined) {
    throw new ImageError('FILES_MISSING', { message: `No unpublished image files ${id}.` });
  }

  if (pending.isPublished) {
    throw buildImageConflict(image.name, `Image files ${id} were already published.`);
  }

  const current = await store.readImageByName(image.name);

  await image.check?.(store.queries, current);

  requireSameSource(image.name, current, source);

  const isAliased = await store.probeImageAlias(image.name);

  if (isAliased) {
    throw buildImageConflict(image.name, `Image name ${image.name} is held by an alias.`);
  }

  await store.writeMetadata({
    filesID: id,
    ref: image.ref,
    arch: image.arch,
    digest: image.digest,
    sourceImpID: image.sourceImpID ?? null,
    lastUsedAtMs: context.atMs,
  });

  await store.allowSeal(id);
  await store.writeImageName(id, image.name, { ref: image.ref, atMs: context.atMs });

  const published = await store.readImageByName(image.name);

  invariant(published?.id === id, 'The published image has its name.');

  return published;
}
