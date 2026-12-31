import { NameSchema } from '@impz/api';
import invariant from 'tiny-invariant';
import type { FilesID } from '../../../core/tables/types';
import { readImageByName, updateImageUse } from '../../../platform/db/create-image';
import type { ImageRecord } from '../../../platform/db/image-record';
import { withImpSavepoint } from '../../../platform/db/with-imp-transaction';
import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import { buildConflictError } from '../../../platform/errors/build-not-found-error';
import { ImpdError } from '../../../platform/errors/impd-error';
import { BUILDER_IMAGE } from '../constants';
import type { ImageHoldsDeps, NewImage, WriteImageName } from '../types';
import { dropUnnamedImagePins } from './drop-unnamed-image-pins';

interface UnpublishedImageFiles {
  readonly id: FilesID;
  readonly holder: string;
}

interface PublishContext {
  readonly atMs: number;
  readonly hostArch: NewImage['arch'];
  readonly writeName: WriteImageName;
  readonly writeMetadata: ImageHoldsDeps<string>['writeMetadata'];
}

export async function writePublishedImage(
  trx: ImpTransaction,
  files: Readonly<UnpublishedImageFiles>,
  image: Readonly<NewImage>,
  context: Readonly<PublishContext>,
): Promise<ImageRecord> {
  const id = files.id;

  if (
    !NameSchema.safeParse(image.name).success ||
    (image.name === BUILDER_IMAGE && image.isBuilder !== true)
  ) {
    throw new ImpdError('BAD_REQUEST', {
      message: `Image name ${image.name} is invalid or reserved.`,
    });
  }

  if (image.arch !== context.hostArch) {
    throw new ImpdError('WRONG_ARCH', {
      message: `Image ${image.name} is ${image.arch}, but this host is ${context.hostArch}.`,
    });
  }

  const pending = await trx
    .selectFrom('artifacts')
    .innerJoin('file_holds', 'file_holds.artifact_id', 'artifacts.id')
    .select((eb) => [
      'artifacts.source_digest',
      eb
        .exists(
          eb
            .selectFrom('artifact_tags')
            .select('name')
            .whereRef('artifact_tags.artifact_id', '=', 'artifacts.id')
            .where('scope', '=', 'images')
            .where('alias_of', 'is', null),
        )
        .as('is_named'),
    ])
    .where('artifacts.id', '=', id)
    .where('artifacts.kind', '=', 'image')
    .where('artifacts.state', '=', 'ready')
    .where('file_holds.holder', '=', files.holder)
    .where('file_holds.label', 'is', null)
    .executeTakeFirst();

  if (pending === undefined) {
    throw new ImpdError('FILES_MISSING', { message: `No unpublished image files ${id}.` });
  }

  if (pending.source_digest !== null || Boolean(pending.is_named)) {
    throw buildConflictError('image', image.name, `Image files ${id} were already published.`);
  }

  const current = await readImageByName(trx, image.name);

  await image.check?.(trx, current);

  if (current?.source === 'imp') {
    throw buildConflictError('image', image.name, `Image ${image.name} is a template.`);
  }

  const named = await context.writeName(
    trx,
    id,
    { scope: 'images', name: image.name },
    { ref: image.ref, atMs: context.atMs },
  );

  if (named.kind === 'refused') {
    throw buildConflictError('image', image.name, `Image name ${image.name} is held by an alias.`);
  }

  await withImpSavepoint(trx, (joined) =>
    context.writeMetadata(joined, { files_id: id, ref: image.ref, arch: image.arch }),
  );

  await trx
    .updateTable('artifacts')
    .set({ source_digest: image.digest })
    .where('id', '=', id)
    .execute();

  await updateImageUse(trx, 'id', [id], context.atMs);

  if (current !== undefined && current.id !== id) {
    await dropUnnamedImagePins(trx, current.id);
  }

  const published = await readImageByName(trx, image.name);

  invariant(published?.id === id, 'The published image has its name.');

  return published;
}
