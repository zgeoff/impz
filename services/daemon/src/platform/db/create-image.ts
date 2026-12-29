import type { GuestArch, ImageSource } from '@impz/api';
import { requireImagePin } from '../../services/access/principal/require-image-pin';
import { readHostGuestArch } from '../arch/read-host-guest-arch';
import { buildConflictError } from '../errors/build-not-found-error';
import {
  RECEIVED_DIGEST_COLUMN,
  resolveImageArtifactRecord,
  selectImageArtifacts,
  selectImageTags,
  toImageRecord,
} from './image-record';
import type { ImageArtifactRecord, ImageRecord } from './image-record';
import type { ImpDatabase, ImpQueries } from './open-database';
import type { LiveGuard } from './types';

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
  readonly sourceImp?: string | null;
}

// Adopts finished files that already sit under the digest's storage key: a row for them, and a name
// tag. A second name for a digest tags the artifact that holds it.
export async function createImage(
  db: ImpDatabase,
  image: NewImage,
  now: number = db.log.now(),
): Promise<ImageRecord> {
  // the alias check and the insert share a transaction, so an alias set during a long write makes
  // the write answer a conflict
  await db.transaction().execute(async (trx) => {
    const alias = await trx
      .selectFrom('artifact_tags')
      .select('name')
      .where('scope', '=', 'images')
      .where('name', '=', image.name)
      .where('alias_of', 'is not', null)
      .executeTakeFirst();

    if (alias !== undefined) {
      throw buildConflictError(
        'image',
        image.name,
        `image name ${image.name} is held by an alias; remove the alias first`,
      );
    }

    const source = image.source ?? 'oci';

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
          kind: source === 'imp' ? 'template' : 'image',
          origin_imp_id: image.sourceImp ?? null,
          parent_id: null,
          storage_key: image.digest,
          digest: null,
          seal_error: null,
          source_digest: image.digest,
          state: 'ready',
          parts: JSON.stringify(['disk']),
          meta: JSON.stringify({
            ref: image.ref,
            source,
            arch: image.arch ?? readHostGuestArch(),
          }),
          size_bytes: image.sizeBytes,
          created_at: now,
          last_used_at: now,
          seal_deferred: 1,
        })
        .execute();
    }

    await trx
      .insertInto('artifact_tags')
      .values({
        scope: 'images',
        name: image.name,
        artifact_id: artifactId,
        alias_of: null,
        ref: image.ref,
        created_at: now,
      })
      .execute();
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
  const row = await selectImageTags(db).where('artifact_tags.name', '=', name).executeTakeFirst();

  return row === undefined ? undefined : toImageRecord(row);
}

// The first name of an artifact that matches either digest, oldest first.
export async function readImageByDigest(
  db: ImpQueries,
  digests: readonly string[],
): Promise<ImageRecord | undefined> {
  const row = await selectImageTags(db)
    .where((eb) =>
      eb.or([
        eb('artifacts.source_digest', 'in', digests),
        eb(RECEIVED_DIGEST_COLUMN, 'in', digests),
      ]),
    )
    .orderBy('artifacts.created_at')
    .orderBy('artifacts.id')
    .orderBy('artifact_tags.name')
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
        eb('artifacts.source_digest', 'in', digests),
        eb(RECEIVED_DIGEST_COLUMN, 'in', digests),
      ]),
    )
    .orderBy('artifacts.created_at')
    .orderBy('artifacts.id')
    .executeTakeFirst();

  return row === undefined ? undefined : resolveImageArtifactRecord(row);
}

export async function listImages(db: ImpQueries): Promise<ImageRecord[]> {
  const rows = await selectImageTags(db).orderBy('artifact_tags.name').execute();

  return rows.map((row) => toImageRecord(row));
}

export async function countImageDigestUses(db: ImpQueries, digest: string): Promise<number> {
  const row = await db
    .selectFrom('artifacts')
    .select((eb) => eb.fn.countAll<number>().as('count'))
    .where('kind', 'in', ['image', 'template'])
    .where('storage_key', '=', digest)
    .executeTakeFirstOrThrow();

  return row.count;
}

export async function updateImagePin(
  db: ImpDatabase,
  name: string,
  pin: Readonly<{ isPinned: boolean; subject: string; guard?: LiveGuard }>,
  refPrefix: string | null = null,
): Promise<ImageRecord | undefined> {
  const updated = await db.transaction().execute(async (trx) => {
    const live = await pin.guard?.(trx);
    const image = await readImageByName(trx, name);

    if (image === undefined) {
      return null;
    }

    const currentPrefix = live === undefined ? refPrefix : requireImagePin(live, image);

    if (currentPrefix !== null && !image.ref.startsWith(currentPrefix)) {
      return null;
    }

    await writeImagePin(trx, image, pin, currentPrefix);

    return readImageByNameOrThrow(trx, name);
  });

  return updated ?? undefined;
}

async function writeImagePin(
  trx: ImpQueries,
  image: ImageRecord,
  pin: Readonly<{ isPinned: boolean; subject: string }>,
  refPrefix: string | null,
): Promise<void> {
  if (pin.isPinned) {
    await trx
      .insertInto('artifact_holders')
      .values({ artifact_id: image.id, holder: `pin:${pin.subject}` })
      .onConflict((conflict) => conflict.doNothing())
      .execute();

    return;
  }

  // A name the caller may not touch can share the artifact, and its pin is not the caller's to
  // clear, so a scoped caller drops only its own.
  const names = await trx
    .selectFrom('artifact_tags')
    .select('ref')
    .where('artifact_id', '=', image.id)
    .where('scope', '=', 'images')
    .where('alias_of', 'is', null)
    .execute();

  const isShared =
    refPrefix !== null && names.some((held) => !(held.ref ?? '').startsWith(refPrefix));

  await trx
    .deleteFrom('artifact_holders')
    .where('artifact_id', '=', image.id)
    .where((eb) =>
      isShared ? eb('holder', '=', `pin:${pin.subject}`) : eb('holder', 'like', 'pin:%'),
    )
    .execute();
}

// the images that name an artifact the imp was made from
export async function countImpsUsingImage(db: ImpQueries, name: string): Promise<number> {
  const row = await db
    .selectFrom('imps')
    .select((eb) => eb.fn.countAll<number>().as('count'))
    .where('image_name', '=', name)
    .executeTakeFirstOrThrow();

  return row.count;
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
    .updateTable('artifacts')
    .set({ last_used_at: at })
    .where('kind', 'in', ['image', 'template'])
    .where((eb) => {
      if (column === 'id') {
        return eb('artifacts.id', 'in', values);
      }

      if (column === 'name') {
        return eb(
          'artifacts.id',
          'in',
          eb
            .selectFrom('artifact_tags')
            .select('artifact_tags.artifact_id')
            .where('artifact_tags.scope', '=', 'images')
            .where('artifact_tags.name', 'in', values),
        );
      }

      return eb.or([
        eb('artifacts.source_digest', 'in', values),
        eb(RECEIVED_DIGEST_COLUMN, 'in', values),
      ]);
    })
    .where('last_used_at', '<', at)
    .execute();
}

export async function updateImageReceivedDigest(
  db: ImpQueries,
  image: Readonly<Pick<ImageRecord, 'id' | 'digest'>>,
  receivedDigest: string,
): Promise<void> {
  await db
    .updateTable('artifacts')
    .set((eb) => ({
      meta: eb.fn('json_set', [
        eb.fn('coalesce', ['artifacts.meta', eb.val('{}')]),
        eb.val('$.receivedDigest'),
        eb.val(receivedDigest),
      ]),
    }))
    .where('id', '=', image.id)
    .where('source_digest', '=', image.digest)
    .execute();
}
