import { NameSchema } from '@impz/api';
import invariant from 'tiny-invariant';
import type { FilesID } from '../../../core/tables/types';
import { readImageByName } from '../../../platform/db/create-image';
import type { ImageRecord } from '../../../platform/db/image-record';
import { probeImageAlias } from '../../../platform/db/probe-image-alias';
import { withImpSavepoint } from '../../../platform/db/with-imp-transaction';
import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import { writeImageName } from '../../../platform/db/write-image-name';
import { buildConflictError } from '../../../platform/errors/build-not-found-error';
import { ImpdError } from '../../../platform/errors/impd-error';
import { BUILDER_IMAGE } from '../constants';
import { requireSameSource } from '../require-same-source';
import type { ImageHoldsDeps, NewImage } from '../types';

interface UnpublishedImageFiles {
  readonly id: FilesID;
  readonly holder: string;
}

interface PublishContext {
  readonly atMs: number;
  readonly hostArch: NewImage['arch'];
  readonly writeMetadata: ImageHoldsDeps<string>['writeMetadata'];
}

export async function writePublishedImage(
  trx: ImpTransaction,
  files: Readonly<UnpublishedImageFiles>,
  image: Readonly<NewImage>,
  context: Readonly<PublishContext>,
): Promise<ImageRecord> {
  const id = files.id;
  const sourceImpID = image.sourceImpID ?? null;
  const kind = sourceImpID === null ? 'image' : 'template';
  const source = sourceImpID === null ? 'oci' : 'imp';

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
    .leftJoin('image_file_metadata', 'image_file_metadata.files_id', 'artifacts.id')
    .select('image_file_metadata.files_id as published_id')
    .where('artifacts.id', '=', id)
    .where('artifacts.kind', '=', kind)
    .where('artifacts.state', '=', 'ready')
    .where('file_holds.holder', '=', files.holder)
    .where('file_holds.label', 'is', null)
    .executeTakeFirst();

  if (pending === undefined) {
    throw new ImpdError('FILES_MISSING', { message: `No unpublished image files ${id}.` });
  }

  if (pending.published_id !== null) {
    throw buildConflictError('image', image.name, `Image files ${id} were already published.`);
  }

  const current = await readImageByName(trx, image.name);

  await image.check?.(trx, current);

  requireSameSource(image.name, current, source);

  const isAliased = await probeImageAlias(trx, image.name);

  if (isAliased) {
    throw buildConflictError('image', image.name, `Image name ${image.name} is held by an alias.`);
  }

  await withImpSavepoint(trx, (joined) =>
    context.writeMetadata(joined, {
      files_id: id,
      ref: image.ref,
      arch: image.arch,
      digest: image.digest,
      received_digest: null,
      source_imp_id: sourceImpID,
      last_used_at: context.atMs,
    }),
  );

  // a capture waits for its name before it is hashed
  await trx
    .updateTable('artifacts')
    .set({ seal_deferred: 0 })
    .where('id', '=', id)
    .where('seal_deferred', '=', 1)
    .execute();

  await writeImageName(trx, id, image.name, { ref: image.ref, atMs: context.atMs });

  const published = await readImageByName(trx, image.name);

  invariant(published?.id === id, 'The published image has its name.');

  return published;
}
