import { NameSchema } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import type { Clock } from '@zgeoff/std';
import { systemClock, toSettledResult } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { FilesID } from '../../core/tables/types';
import {
  countImpsUsingImage,
  listImages,
  readImageByName,
  updateImagePin,
  updateImageUse,
} from '../../platform/db/create-image';
import type { ImageRecord } from '../../platform/db/create-image';
import { listImageAliases } from '../../platform/db/list-image-aliases';
import type { ImpDatabase, ImpQueries } from '../../platform/db/open-database';
import { readImageByAlias } from '../../platform/db/read-image-by-alias';
import { removeImageAlias } from '../../platform/db/remove-image-alias';
import type { LiveGuard } from '../../platform/db/types';
import { updateAliasedImageUse } from '../../platform/db/update-aliased-image-use';
import { updateImageAlias } from '../../platform/db/update-image-alias';
import { withImpSavepoint, withImpTransaction } from '../../platform/db/with-imp-transaction';
import type { ImpTransaction, JoinedTransaction } from '../../platform/db/with-imp-transaction';
import {
  buildConflictError,
  buildForbiddenError,
  buildNotFoundError,
} from '../../platform/errors/build-not-found-error';
import { ImpdError } from '../../platform/errors/impd-error';
import type { StreamedRunner } from '../../platform/process/command-runner';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import { writeTag } from '../../vm/storage/artifacts/write-tag';
import type { DiskBudget } from '../../vm/storage/disk-budget';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import type { StorageGate } from '../../vm/storage/storage-gate';
import type { ImpsConfig } from '../imps-config';
import { createImageBuilds } from './build/create-image-builds';
import type { ImageBuilds } from './build/create-image-builds';
import type { Builders } from './builders/create-builders';
import { FALLBACK_DEFAULT_IMAGE, createImageAdds } from './create-image-adds';
import type { ImageAdds } from './create-image-adds';
import { createImageEviction } from './eviction/create-image-eviction';
import { createImageWriter } from './rootfs/create-image-writer';
import type { ImageWriterDeps } from './rootfs/create-image-writer';

interface ImageHold<Holder extends string> {
  readonly holder: Holder;
}

interface NewImage extends Pick<ImageRecord, 'name' | 'ref' | 'digest' | 'arch'> {
  readonly check?: (db: ImpQueries, current: ImageRecord | undefined) => Promise<void>;
  readonly isBuilder?: boolean;
}

interface ImageHoldsDeps<Holder extends string> {
  readonly openHolds: (feature: string) => { readonly buildHolder: (key: string) => Holder };
  readonly dropFiles: (
    joined: JoinedTransaction,
    hold: ImageHold<Holder>,
    id?: FilesID,
  ) => Promise<void>;
  readonly writeMetadata: (
    joined: JoinedTransaction,
    row: Readonly<{ files_id: FilesID; ref: string; arch: NewImage['arch'] }>,
  ) => Promise<void>;
}

export interface ImageHolds<Holder extends string> {
  readonly newHold: ImageHold<Holder>;
  readonly publishImage: (id: FilesID, image: NewImage) => Promise<ImageRecord>;
  readonly afterImps: () => Promise<boolean>;
  readonly retryUnpublished: () => Promise<boolean>;
}

export type ImageService = ImageAdds &
  ImageBuilds & {
    readonly listImages: () => Promise<ImageRecord[]>;
    readonly readImage: (name: string) => Promise<ImageRecord | undefined>;
    readonly removeImage: (name: string, guard?: LiveGuard) => Promise<void>;

    // records the image's use as it reads it, so an eviction keeps it for the call that follows
    readonly resolveImage: (name?: string) => Promise<ImageRecord>;

    // reads the image and records no use: the create that follows records it in the transaction
    // that checks its caller, so a refused create leaves the image as it was
    readonly resolveCallerImage: (name?: string) => Promise<ImageRecord>;

    readonly updateImageAlias: (
      alias: string,
      image: string,
      create?: boolean,
      guard?: LiveGuard,
    ) => Promise<ImageRecord>;
    readonly removeImageAlias: (alias: string, guard?: LiveGuard) => Promise<void>;

    // each image name's aliases, sorted; an image with none has no entry
    readonly listImageAliases: (
      names: readonly string[],
    ) => Promise<ReadonlyMap<string, readonly string[]>>;

    readonly findDefaultImage: () => Promise<ImageRecord | undefined>;

    // `subject` names the caller in the pin's holder; an unpin drops every pin of the image
    readonly updateImagePin: (
      name: string,
      pin: Readonly<{ isPinned: boolean; subject: string }>,
      refPrefix: string | null,
      guard?: LiveGuard,
    ) => Promise<ImageRecord>;

    readonly runImageEviction: () => Promise<void>;
    readonly openImageHolds: <Holder extends string>(
      deps: Readonly<ImageHoldsDeps<Holder>>,
    ) => ImageHolds<Holder>;
  };

export interface ImageServiceDeps {
  readonly config: ImpsConfig;
  readonly db: ImpDatabase;
  readonly storage: Pick<StorageBackend, 'readUsage'>;

  // built with the VM runtime, so the service reaches them late
  readonly findArtifacts: () => Pick<ArtifactService, 'releaseArtifact'>;
  readonly readRetention: () => () => Promise<void>;
  readonly writeArtifact: ImageWriterDeps['writeArtifact'];

  readonly storageGate: StorageGate;

  readonly diskBudget: Pick<DiskBudget, 'withRoom' | 'withGrowingRoom'>;

  readonly readBuilders: () => Builders | null;

  readonly builderImagePullMs?: number | undefined;

  readonly startPullLimit?: (pullMs: number) => AbortSignal;

  readonly seedRef?: string | null;

  readonly clock?: Pick<Clock, 'now'>;

  readonly runStreamed: StreamedRunner;

  readonly runCommand: ImageWriterDeps['runCommand'];

  readonly startTar: ImageWriterDeps['startTar'];

  readonly countTreeBytes: ImageWriterDeps['countTreeBytes'];

  readonly startTimer: ImageWriterDeps['startTimer'];
}

export function createImageService(deps: ImageServiceDeps): ImageService {
  const clock = deps.clock ?? systemClock;

  const writer = createImageWriter({
    ...deps,
    clock,
  });

  const builds = createImageBuilds({ ...deps, clock }, writer);
  const adds = createImageAdds({ ...deps, clock }, writer);

  const eviction = createImageEviction({
    config: deps.config,
    db: deps.db,
    storage: deps.storage,
    findArtifacts: deps.findArtifacts,
    readRetention: deps.readRetention,
    storageGate: deps.storageGate,
    clock,
  });

  const runEviction = async (): Promise<void> => {
    try {
      await eviction.runEviction();
    } catch (error) {
      getImpdLogger('image').error('image eviction: {error}', { error: getErrorMessage(error) });
    }
  };

  const withEviction = async (write: () => Promise<ImageRecord>): Promise<ImageRecord> => {
    try {
      return await write();
    } finally {
      await runEviction();
    }
  };

  const readDefaultImage = async (): Promise<ImageRecord | undefined> => {
    for (const name of [deps.config.defaultImage, FALLBACK_DEFAULT_IMAGE]) {
      const image = await readImageByName(deps.db, name);

      if (image !== undefined) {
        return image;
      }

      const aliased = await readImageByAlias(deps.db, name);

      if (aliased !== undefined) {
        return aliased;
      }
    }

    return undefined;
  };

  const resolveImageName = async (name: string): Promise<ImageRecord | undefined> => {
    // The use goes in before the read, so an eviction either sees it and keeps the image, or
    // removed the image first and the read finds nothing.
    await updateImageUse(deps.db, 'name', [name], clock.now());

    const image = await readImageByName(deps.db, name);

    return image ?? updateAliasedImageUse(deps.db, name, clock.now());
  };

  const readImageNamed = async (name: string): Promise<ImageRecord | undefined> => {
    const image = await readImageByName(deps.db, name);

    return image ?? readImageByAlias(deps.db, name);
  };

  const resolveImageWith = async (
    name: string | undefined,
    readCandidate: (candidate: string) => Promise<ImageRecord | undefined>,
  ): Promise<ImageRecord> => {
    const names = name === undefined ? [deps.config.defaultImage, FALLBACK_DEFAULT_IMAGE] : [name];

    for (const candidate of names) {
      const image = await readCandidate(candidate);

      if (image !== undefined) {
        return image;
      }
    }

    throw buildNotFoundError('image', name ?? deps.config.defaultImage);
  };

  // The name goes and the artifact stays while an imp, a pin or another name holds it. A pin that
  // no name is left to unpin would keep the files for good, so it goes with the last name.
  const removeImageName = (image: ImageRecord, guard: LiveGuard | undefined): Promise<void> =>
    withImpTransaction(deps.db, async (trx) => {
      await guard?.(trx);

      // an imp or an alias that appears after the first check fails the check again
      const current = await readImageByName(trx, image.name);

      if (current?.id !== image.id) {
        throw buildConflictError(
          'image',
          image.name,
          `image ${image.name} changed during the remove; check it, then retry`,
        );
      }

      await requireUnusedImage(trx, current);

      const artifacts = deps.findArtifacts();

      await artifacts.releaseArtifact(
        image.id,
        { tag: { scope: 'images', name: image.name } },
        trx,
      );

      await dropUnnamedImagePins(trx, image.id);
    });

  return {
    ...adds,
    ...builds,
    addImage: (...args) => withEviction(() => adds.addImage(...args)),
    runImageBuild: (...args) => withEviction(() => builds.runImageBuild(...args)),
    buildImageFromContext: (...args) => withEviction(() => builds.buildImageFromContext(...args)),
    listImages: () => listImages(deps.db),
    readImage: (name) => readImageByName(deps.db, name),
    removeImage: async (name, guard) => {
      const image = await readImageByName(deps.db, name);

      if (image === undefined) {
        throw buildNotFoundError('image', name);
      }

      await requireUnusedImage(deps.db, image);

      await deps.storageGate.join(() => removeImageName(image, guard));
    },
    updateImagePin: async (name, pin, refPrefix, guard) => {
      const image = await updateImagePin(
        deps.db,
        name,
        { ...pin, ...(guard !== undefined && { guard }) },
        refPrefix,
      );

      if (image !== undefined) {
        return image;
      }

      const held = refPrefix === null ? undefined : await readImageByName(deps.db, name);

      if (refPrefix !== null && held !== undefined) {
        throw buildForbiddenError(`image ${name} has a ref that does not start with ${refPrefix}`);
      }

      throw buildNotFoundError('image', name);
    },
    resolveImage: (name) => resolveImageWith(name, resolveImageName),
    resolveCallerImage: (name) => resolveImageWith(name, readImageNamed),
    updateImageAlias: async (alias, imageName, create, guard) => {
      const image = await updateImageAlias(deps.db, alias, imageName, {
        ...(create !== undefined && { create }),
        ...(guard !== undefined && { guard }),
      });

      if (image !== undefined) {
        return image;
      }

      const target = await readImageByName(deps.db, imageName);

      if (target === undefined) {
        throw buildNotFoundError('image', imageName);
      }

      throw buildConflictError(
        'image',
        alias,
        `alias ${alias} is the name of an image; pick another alias`,
      );
    },
    removeImageAlias: async (alias, guard) => {
      if (!(await removeImageAlias(deps.db, alias, guard))) {
        throw buildNotFoundError('image alias', alias);
      }
    },
    listImageAliases: (names) => listImageAliases(deps.db, names),
    findDefaultImage: readDefaultImage,
    runImageEviction: runEviction,
    openImageHolds: (holdsDeps) => createImageHolds(holdsDeps, deps),
  };
}

async function requireUnusedImage(db: ImpQueries, image: Readonly<ImageRecord>): Promise<void> {
  const users = await countImpsUsingImage(db, image.name);
  const found = await listImageAliases(db, [image.name]);

  const aliases = found.get(image.name) ?? [];
  const reasons: string[] = [];

  if (users > 0) {
    reasons.push(`used by ${String(users)} imp(s)`);
  }

  if (aliases.length > 0) {
    reasons.push(
      `pointed at by alias ${aliases.join(', ')}; remove ${aliases.length === 1 ? 'it' : 'them'} with image unalias first`,
    );
  }

  if (reasons.length > 0) {
    throw buildConflictError(
      'image',
      image.name,
      `image ${image.name} is ${reasons.join(' and ')}`,
    );
  }
}

async function dropUnnamedImagePins(db: ImpQueries, id: string): Promise<void> {
  const remaining = await db
    .selectFrom('artifact_tags')
    .select('name')
    .where('artifact_id', '=', id)
    .where('scope', '=', 'images')
    .executeTakeFirst();

  if (remaining === undefined) {
    await db
      .deleteFrom('file_holds')
      .where('artifact_id', '=', id)
      .where('holder', 'like', 'pin:%')
      .execute();
  }
}

function createImageHolds<Holder extends string>(
  holds: Readonly<ImageHoldsDeps<Holder>>,
  deps: Pick<ImageServiceDeps, 'db' | 'storageGate' | 'config'>,
): ImageHolds<Holder> {
  const newHold = { holder: holds.openHolds('images').buildHolder('new') };

  const failed = new Set<FilesID>();

  const dropUnpublished = (trx: ImpTransaction, id?: FilesID) =>
    withImpSavepoint(trx, (joined) => holds.dropFiles(joined, newHold, id));

  const tryReleaseUnpublished = async (id: FilesID): Promise<boolean> => {
    const cleanup = await toSettledResult(
      withImpTransaction(deps.db, (trx) => dropUnpublished(trx, id)),
    );

    if (cleanup.status === 'rejected') {
      failed.add(id);

      getImpdLogger('image').warning('could not release unpublished image files {id}: {error}', {
        id,
        error: getErrorMessage(cleanup.reason),
      });

      return false;
    }

    failed.delete(id);

    return true;
  };

  return {
    newHold,
    publishImage: (id, image) =>
      deps.storageGate.join(async () => {
        try {
          const imageRecord = await withImpTransaction(deps.db, async (trx, atMs) => {
            const published = await writePublishedImage(
              trx,
              { id, holder: newHold.holder },
              image,
              { atMs, hostArch: deps.config.guestArch, writeMetadata: holds.writeMetadata },
            );

            await dropUnpublished(trx, id);

            return published;
          });

          failed.delete(id);

          return imageRecord;
        } catch (error) {
          await tryReleaseUnpublished(id);

          throw error;
        }
      }),
    retryUnpublished: () => {
      if (failed.size === 0) {
        return Promise.resolve(false);
      }

      return deps.storageGate.join(async () => {
        const pending = [...failed];
        let released = false;

        for (const id of pending) {
          const cleaned = await tryReleaseUnpublished(id);

          released = cleaned || released;
        }

        return released;
      });
    },
    afterImps: () =>
      deps.storageGate.join(async () => {
        const pending = await deps.db
          .selectFrom('file_holds')
          .select('artifact_id')
          .where('holder', '=', newHold.holder)
          .where('label', 'is', null)
          .executeTakeFirst();

        if (pending === undefined) {
          return false;
        }

        await withImpTransaction(deps.db, (trx) => dropUnpublished(trx));

        return true;
      }),
  };
}

interface UnpublishedImageFiles {
  readonly id: FilesID;
  readonly holder: string;
}

async function writePublishedImage(
  trx: ImpTransaction,
  files: Readonly<UnpublishedImageFiles>,
  image: Readonly<NewImage>,
  context: Readonly<{
    atMs: number;
    hostArch: NewImage['arch'];
    writeMetadata: ImageHoldsDeps<string>['writeMetadata'];
  }>,
): Promise<ImageRecord> {
  const id = files.id;

  if (
    !NameSchema.safeParse(image.name).success ||
    (image.name === 'imp-builder' && image.isBuilder !== true)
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

  const named = await writeTag(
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
