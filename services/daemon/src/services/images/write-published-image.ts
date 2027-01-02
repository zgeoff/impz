import { NameSchema } from '@impz/api';
import invariant from 'tiny-invariant';
import { buildRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { FilesID } from '../../core/tables/types';
import { buildImageConflict } from './build-image-conflict';
import { checkSameSource } from './check-same-source';
import { BUILDER_IMAGE } from './constants';
import type { ImageHoldsDeps, ImagePublishing, ImageRecord, NewImage } from './types';

interface UnpublishedImageFiles<Holder extends string> {
  readonly id: FilesID;
  readonly holder: Holder;
}

interface PublishContext<Holder extends string> extends Pick<
  ImageHoldsDeps<Holder>,
  'buildFilesMissingError'
> {
  readonly atMs: number;
  readonly hostArch: NewImage['arch'];
}

export async function writePublishedImage<Holder extends string>(
  store: Readonly<ImagePublishing<Holder>>,
  files: Readonly<UnpublishedImageFiles<Holder>>,
  image: Readonly<NewImage>,
  context: Readonly<PublishContext<Holder>>,
): Promise<ImageRecord | Refused> {
  const id = files.id;
  const kind = image.sourceImpID === undefined ? 'image' : 'template';
  const source = image.sourceImpID === undefined ? 'oci' : 'imp';

  if (
    !NameSchema.safeParse(image.name).success ||
    (image.name === BUILDER_IMAGE && image.isBuilder !== true)
  ) {
    return buildRefused('BAD_REQUEST', `Image name ${image.name} is invalid or reserved.`);
  }

  if (image.arch !== context.hostArch) {
    return buildRefused(
      'WRONG_ARCH',
      `Image ${image.name} is ${image.arch}, but this host is ${context.hostArch}.`,
    );
  }

  const pending = await store.readUnpublished({ ...files, kind });

  if (pending === undefined) {
    throw context.buildFilesMissingError(`No unpublished image files ${id}.`);
  }

  if (pending.isPublished) {
    return buildImageConflict(image.name, `Image files ${id} were already published.`);
  }

  const current = await store.readImageByName(image.name);
  const denied = await image.check?.(store.queries, current);

  const refused = denied ?? checkSameSource(image.name, current, source);

  if (refused !== null) {
    return refused;
  }

  const isAliased = await store.probeImageAlias(image.name);

  if (isAliased) {
    return buildImageConflict(image.name, `Image name ${image.name} is held by an alias.`);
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
