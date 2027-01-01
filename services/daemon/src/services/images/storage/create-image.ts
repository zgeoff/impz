import type { GuestArch, ImageSource } from '@impz/api';
import { readHostGuestArch } from '../../../platform/arch/read-host-guest-arch';
import type { ImpDatabase, ImpQueries } from '../../../platform/db/open-database';
import { writeImageName } from '../../../platform/db/write-image-name';
import { buildConflictError } from '../../../platform/errors/build-not-found-error';
import {
  resolveImageArtifactRecord,
  selectImageArtifacts,
  selectNamedImages,
  toImageRecord,
} from './image-record';
import type { ImageArtifactRecord, ImageRecord } from './image-record';
import { probeImageAlias } from './probe-image-alias';

export type { ImageArtifactRecord, ImageRecord } from './image-record';

export interface NewImage {
  readonly name: string;
  readonly ref: string;

  // the image's digest, which also names its files
  readonly digest: string;
  readonly sizeBytes: number;

  readonly source?: ImageSource;

  // the host's own when left out
  readonly arch?: GuestArch;

  // the ID of the imp that a template was made from
  readonly sourceImpID?: string | null;
}

// Adopts finished files that already sit under the digest's storage key: a row for them, and a
// name. A second name for a digest goes to the artifact that holds it.
export async function createImage(
  db: ImpDatabase,
  image: NewImage,
  now: number = db.log.now(),
): Promise<ImageRecord> {
  // the checks and the insert share a transaction, so a name taken during a long write makes the
  // write answer a conflict
  await db.transaction().execute(async (trx) => {
    const isAliased = await probeImageAlias(trx, image.name);

    if (isAliased) {
      throw buildConflictError(
        'image',
        image.name,
        `image name ${image.name} is held by an alias; remove the alias first`,
      );
    }

    if ((await readImageByName(trx, image.name)) !== undefined) {
      throw buildConflictError('image', image.name, `image ${image.name} exists`);
    }

    const existing = await trx
      .selectFrom('artifacts')
      .select('id')
      .where('storage_key', '=', image.digest)
      .executeTakeFirst();

    const artifactId = existing?.id ?? Bun.randomUUIDv7();

    if (existing === undefined) {
      await trx
        .insertInto('artifacts')
        .values({
          id: artifactId,
          kind: image.source === 'imp' ? 'template' : 'image',
          origin_imp_id: image.sourceImpID ?? null,
          parent_id: null,
          storage_key: image.digest,
          digest: null,
          seal_error: null,
          source_digest: null,
          state: 'ready',
          parts: JSON.stringify(['disk']),
          meta: null,
          size_bytes: image.sizeBytes,
          created_at: now,
          last_used_at: now,
          seal_deferred: 1,
        })
        .execute();

      await trx
        .insertInto('image_file_metadata')
        .values({
          files_id: artifactId,
          ref: image.ref,
          arch: image.arch ?? readHostGuestArch(),
          digest: image.digest,
          source_imp_id: image.sourceImpID ?? null,
          last_used_at: now,
        })
        .execute();
    }

    await writeImageName(trx, artifactId, image.name, { ref: image.ref, atMs: now });
  });

  return readImageByNameOrThrow(db, image.name);
}

async function readImageByNameOrThrow(db: ImpQueries, name: string): Promise<ImageRecord> {
  const image = await readImageByName(db, name);

  if (image === undefined) {
    throw new Error(`image ${name} was written and is gone`);
  }

  return image;
}

export async function readImageByName(
  db: ImpQueries,
  name: string,
): Promise<ImageRecord | undefined> {
  const row = await selectNamedImages(db).where('named.label', '=', name).executeTakeFirst();

  return row === undefined ? undefined : toImageRecord(row);
}

// The first name of an artifact that matches either digest, oldest first.
export async function readImageByDigest(
  db: ImpQueries,
  digests: readonly string[],
): Promise<ImageRecord | undefined> {
  const row = await selectNamedImages(db)
    .where((eb) =>
      eb.or([
        eb('image_file_metadata.digest', 'in', digests),
        eb('image_file_metadata.received_digest', 'in', digests),
      ]),
    )
    .orderBy('artifacts.created_at')
    .orderBy('artifacts.id')
    .orderBy('named.label')
    .executeTakeFirst();

  return row === undefined ? undefined : toImageRecord(row);
}

export async function readImageArtifact(
  db: ImpQueries,
  id: string,
): Promise<ImageArtifactRecord | undefined> {
  const row = await selectImageArtifacts(db).where('artifacts.id', '=', id).executeTakeFirst();

  return row === undefined ? undefined : resolveImageArtifactRecord(row);
}

// The oldest artifact that matches either digest, with a name or without one.
export async function readImageArtifactByDigest(
  db: ImpQueries,
  digests: readonly string[],
): Promise<ImageArtifactRecord | undefined> {
  const row = await selectImageArtifacts(db)
    .where((eb) =>
      eb.or([
        eb('image_file_metadata.digest', 'in', digests),
        eb('image_file_metadata.received_digest', 'in', digests),
      ]),
    )
    .orderBy('artifacts.created_at')
    .orderBy('artifacts.id')
    .executeTakeFirst();

  return row === undefined ? undefined : resolveImageArtifactRecord(row);
}

export async function listImages(db: ImpQueries): Promise<ImageRecord[]> {
  const rows = await selectNamedImages(db).orderBy('named.label').execute();

  return rows.map((row) => toImageRecord(row));
}

// A use moves `last_used_at` forward only.
export async function updateImageUse(
  db: ImpQueries,
  column: 'id' | 'name' | 'digest',
  values: readonly string[],
  at: number,
): Promise<void> {
  if (values.length === 0) {
    return;
  }

  await db
    .updateTable('image_file_metadata')
    .set({ last_used_at: at })
    .where((eb) => {
      if (column === 'id') {
        return eb('files_id', 'in', values);
      }

      if (column === 'name') {
        return eb(
          'files_id',
          'in',
          eb
            .selectFrom('file_holds')
            .select('artifact_id')
            .where('holder', '=', 'images')
            .where('label', 'in', values),
        );
      }

      return eb.or([eb('digest', 'in', values), eb('received_digest', 'in', values)]);
    })
    .where('last_used_at', '<', at)
    .execute();
}
