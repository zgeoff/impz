import { existsSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { GuestArch } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import type { Clock } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { requireGuestArch } from '../../../platform/arch/require-guest-arch';
import type { ImageRecord, NewImage } from '../../../platform/db/create-image';
import type { ImpDatabase } from '../../../platform/db/open-database';
import { buildConflictError } from '../../../platform/errors/build-not-found-error';
import { ImpdError } from '../../../platform/errors/impd-error';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import { buildKeyedMutex } from '../../../platform/process/keyed-mutex';
import type { CommandRunner } from '../../../platform/process/run-command';
import type { StreamedRunner } from '../../../platform/process/run-streamed';
import { buildImagePaths } from '../../../vm/storage/build-imp-paths';
import type { DiskBudget } from '../../../vm/storage/disk-budget';
import type { StorageBackend } from '../../../vm/storage/storage-backend';
import type { StorageGate } from '../../../vm/storage/storage-gate';
import type { ImpsConfig } from '../../imps-config';
import { writeGuestTar } from '../build/run-guest-build';
import type { GuestExec } from '../builders/guest-exec';
import { buildImageRuntimeConfig } from '../derive-image-name';
import { readHeldImage } from '../read-held-image';
import { writeImageRow } from '../write-image-row';
import { buildPinnedOCIRef } from './build-pinned-oci-ref';
import { pickOCIGuestArch } from './pick-oci-guest-arch';
import { planRootfs } from './plan-rootfs';
import { readOciConfig } from './read-oci-config';
import { removeUnusedRootfs } from './remove-unused-rootfs';
import type { TarUsage } from './types';
import { writeExt4Image } from './write-ext4-image';
import { writeImageConfig } from './write-image-config';
import { writeOciTar } from './write-oci-tar';
import type { WriteStreamedTarOptions } from './write-streamed-tar';

interface BuilderImageOptions {
  readonly signal: AbortSignal;

  readonly onFetched: () => void;
}

interface GuestImageSource {
  readonly ref: string;

  // the platform manifest's digest of a pulled image; null for an image built in the builder
  readonly manifestDigest: string | null;
}

export interface ImageWriter {
  readonly createBuilderImage: (
    imageName: string,
    options: Readonly<BuilderImageOptions>,
  ) => Promise<ImageRecord>;

  readonly writeGuestImage: (
    exec: GuestExec,
    imageName: string,
    source: Readonly<GuestImageSource>,
    signal: AbortSignal,
  ) => Promise<ImageRecord>;

  readonly removeIdleRootfs: (digest: string) => Promise<boolean>;

  readonly removeIdleImage: (digest: string, removeRow: () => Promise<boolean>) => Promise<boolean>;

  // A restore or a move publishes a rootfs and its row outside this writer.
  readonly withPublisher: <T>(
    digest: string,
    imageName: string,
    publish: () => Promise<T>,
  ) => Promise<T>;
}

export interface ImageWriterDeps {
  readonly config: ImpsConfig;
  readonly db: ImpDatabase;
  readonly storage: StorageBackend;

  readonly storageGate: StorageGate;

  readonly diskBudget: Pick<DiskBudget, 'withGrowingRoom'>;

  readonly clock: Pick<Clock, 'now'>;

  readonly runStreamed: StreamedRunner;

  readonly runCommand: CommandRunner;

  readonly startTar: WriteStreamedTarOptions['startTar'];

  readonly countTreeBytes: WriteStreamedTarOptions['countTreeBytes'];

  readonly startTimer: WriteStreamedTarOptions['startTimer'];
}

interface StagedTar {
  readonly usage: TarUsage;
  readonly digest: string;
  readonly config: unknown;
}

interface GuestRootfs {
  // streams the image's tar to the file, and says what the stream held
  readonly writeTar: (tarPath: string) => Promise<StagedTar>;
  readonly arch: GuestArch;
  readonly imageName: string;
  readonly ref: string;
  readonly signal: AbortSignal;
}

export function createImageWriter(deps: ImageWriterDeps): ImageWriter {
  const storageGate = deps.storageGate;
  const logger = getImpdLogger('image');

  const publishers = new Map<string, number>();
  const freshRootfs = new Set<string>();

  const guestRootfsLock = buildKeyedMutex();

  const writeDockerImageRow = async (
    imageName: string,
    ref: string,
    digest: string,
    stored: Readonly<Pick<NewImage, 'sizeBytes' | 'arch'>>,
  ): Promise<ImageRecord> => {
    const at = deps.clock.now();

    const existing = await readHeldImage(deps.db, imageName, at);

    requireDockerImage(existing);

    if (existing?.digest === digest) {
      return existing;
    }

    const written = await writeImageRow(
      deps.db,
      existing,
      { name: imageName, ref, digest, ...stored },
      at,
    );

    if (existing !== undefined) {
      await removeIdleRootfs(existing.digest);
    }

    return written;
  };

  const removeIdleRootfs = (digest: string): Promise<boolean> =>
    guestRootfsLock.runExclusive(digest, async () => {
      if (publishers.has(digest)) {
        freshRootfs.add(digest);

        return false;
      }

      await removeUnusedRootfs(deps.db, deps.storage, digest);

      return true;
    });

  const removeIdleImage = (digest: string, removeRow: () => Promise<boolean>): Promise<boolean> =>
    guestRootfsLock.runExclusive(digest, async () => {
      if (publishers.has(digest) || !(await removeRow())) {
        return false;
      }

      await removeUnusedRootfs(deps.db, deps.storage, digest);

      return true;
    });

  const holdPublisher = (digest: string): Promise<void> =>
    guestRootfsLock.runExclusive(digest, () => {
      publishers.set(digest, (publishers.get(digest) ?? 0) + 1);

      return Promise.resolve();
    });

  const releasePublisher = (digest: string, imageName: string): Promise<void> =>
    guestRootfsLock.runExclusive(digest, async () => {
      const left = (publishers.get(digest) ?? 1) - 1;

      if (left > 0) {
        publishers.set(digest, left);

        return;
      }

      publishers.delete(digest);

      if (!freshRootfs.delete(digest)) {
        return;
      }

      try {
        await removeUnusedRootfs(deps.db, deps.storage, digest);
      } catch (error) {
        logger.warning(
          'image {imageName}: could not remove the unused rootfs of {digest}: {error}',
          {
            imageName,
            digest,
            error: getErrorMessage(error),
          },
        );
      }
    });

  const writeGuestRootfsAndRow = async (guest: Readonly<GuestRootfs>): Promise<ImageRecord> => {
    const written: { tar: StagedTar | null; isHeld: boolean } = { tar: null, isHeld: false };

    try {
      await deps.storage.createImage(
        () => {
          invariant(written.tar !== null, 'the image is named once its tar is written');

          return written.tar.digest;
        },
        async (directory) => {
          const tarPath = join(directory, 'root.tar');

          writeFileSync(tarPath, '', { mode: 0o600 });

          const staged = await guest.writeTar(tarPath);

          written.tar = staged;

          guest.signal.throwIfAborted();

          await holdPublisher(staged.digest);

          written.isHeld = true;

          // A rootfs of this digest that exists already stays, and the storage drops this stage.
          if (existsSync(buildImagePaths(deps.config.dataDir, staged.digest).rootfs)) {
            return;
          }

          // A ZFS mount can fail after the rootfs is published, so the rootfs is marked before
          // the write and the cleanup still removes it.
          freshRootfs.add(staged.digest);

          await writeRootfs(directory, tarPath, staged);
        },
      );

      guest.signal.throwIfAborted();

      invariant(written.tar !== null, 'the image is named once its tar is written');

      const digest = written.tar.digest;

      return await writeDockerImageRow(guest.imageName, guest.ref, digest, {
        sizeBytes: readDiskUsage(buildImagePaths(deps.config.dataDir, digest).rootfs),
        arch: guest.arch,
      });
    } finally {
      if (written.isHeld && written.tar !== null) {
        await releasePublisher(written.tar.digest, guest.imageName);
      }
    }
  };

  const writeGuestImage = (
    exec: GuestExec,
    imageName: string,
    source: Readonly<GuestImageSource>,
    signal: AbortSignal,
  ): Promise<ImageRecord> => {
    const maxBytes = deps.config.build.imageMaxBytes;

    return deps.diskBudget.withGrowingRoom((grow) =>
      storageGate.join(() =>
        writeGuestRootfsAndRow({
          writeTar: async (tarPath) => {
            const exported = await writeGuestTar({
              exec,
              tarPath,
              limits: { maxBytes, maxFiles: deps.config.build.imageMaxFiles },
              signal,
              grow,
              startTar: deps.startTar,
              countTreeBytes: deps.countTreeBytes,
              startTimer: deps.startTimer,
            });

            return {
              usage: exported.usage,
              digest: source.manifestDigest ?? exported.digest,
              config: exported.config,
            };
          },

          // the builder boots on the host's own architecture
          arch: deps.config.guestArch,
          imageName,
          ref: source.ref,
          signal,
        }),
      ),
    );
  };

  const createBuilderImage = async (
    imageName: string,
    options: Readonly<BuilderImageOptions>,
  ): Promise<ImageRecord> => {
    const ref = deps.config.build.image;
    const signal = options.signal;
    const build = deps.config.build;
    const limits = { maxBytes: build.imageMaxBytes, maxFiles: build.imageMaxFiles };

    const image = await readOciConfig(ref, signal, deps.runCommand);

    const arch = requireBuilderArch(ref, image.architecture, deps.config.guestArch);

    return deps.diskBudget.withGrowingRoom((grow) =>
      storageGate.join(() =>
        writeGuestRootfsAndRow({
          writeTar: async (tarPath) => {
            const usage = await writeOciTar({
              ref: buildPinnedOCIRef(ref, image.digest),
              tarPath,
              limits,
              signal,
              grow,
              runStreamed: deps.runStreamed,
              startTar: deps.startTar,
              countTreeBytes: deps.countTreeBytes,
              startTimer: deps.startTimer,
            });

            options.onFetched();

            return { usage, digest: image.digest, config: image.config };
          },
          arch,
          imageName,
          ref,
          signal: new AbortController().signal,
        }),
      ),
    );
  };

  const withPublisher = async <T>(
    digest: string,
    imageName: string,
    publish: () => Promise<T>,
  ): Promise<T> => {
    await holdPublisher(digest);

    try {
      return await publish();
    } finally {
      await releasePublisher(digest, imageName);
    }
  };

  return { createBuilderImage, writeGuestImage, removeIdleRootfs, removeIdleImage, withPublisher };
}

// The tar is written next to the image in the stage of the image's storage, so a start of impd
// that removes the stage removes the tar. Both are private until the stage is published.
async function writeRootfs(
  directory: string,
  tarPath: string,
  staged: Readonly<StagedTar>,
): Promise<void> {
  const fixes = await writeImageConfig({
    tarPath,
    contents: JSON.stringify(buildImageRuntimeConfig(staged.config)),
    usage: staged.usage,
  });

  const plan = planRootfs({ bytes: staged.usage.allocatedBytes, inodes: staged.usage.inodes });

  await writeExt4Image(tarPath, join(directory, 'rootfs.ext4'), plan, fixes);

  writeFileSync(join(directory, 'config.json'), JSON.stringify(staged.config ?? {}, null, 2));
  rmSync(tarPath, { force: true });
}

export function requireDockerImage(existing: ImageRecord | undefined): void {
  if (existing?.source === 'imp') {
    throw buildConflictError(
      'image',
      existing.name,
      `image ${existing.name} is a template; make it again from an imp, or pick another name`,
    );
  }
}

function readDiskUsage(path: string): number {
  return statSync(path).blocks * 512;
}

// An oci-fetch from before guest architectures prints none, and ran on the host's own platform.
function requireBuilderArch(
  ref: string,
  architecture: string | undefined,
  host: GuestArch,
): GuestArch {
  if (architecture === undefined) {
    return host;
  }

  const arch = pickOCIGuestArch(architecture);

  if (arch === null) {
    throw new ImpdError('BAD_REQUEST', {
      message: `the builder image ${ref} is for ${architecture}, which impd does not boot`,
    });
  }

  requireGuestArch(`the builder image ${ref}`, arch, host);

  return arch;
}
