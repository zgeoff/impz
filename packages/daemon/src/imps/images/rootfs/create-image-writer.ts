import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { GuestArch } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import type { Clock } from '@zgeoff/std';
import { requireGuestArch } from '../../../platform/arch/require-guest-arch';
import type { ImageRecord, NewImage } from '../../../platform/db/create-image';
import type { ImpDatabase } from '../../../platform/db/open-database';
import { buildConflictError } from '../../../platform/errors/build-not-found-error';
import { ImpdError } from '../../../platform/errors/impd-error';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import { buildKeyedMutex } from '../../../platform/process/keyed-mutex';
import { runChecked } from '../../../platform/process/run-command';
import type { CommandRunner } from '../../../platform/process/run-command';
import type { StreamedRunner } from '../../../platform/process/run-streamed';
import { createSingleFlight } from '../../../platform/process/single-flight';
import { buildImagePaths, buildImagesDir } from '../../../vm/storage/build-imp-paths';
import type { DiskBudget } from '../../../vm/storage/disk-budget';
import type { StorageBackend } from '../../../vm/storage/storage-backend';
import type { StorageGate } from '../../../vm/storage/storage-gate';
import type { ImpsConfig } from '../../imps-config';
import { writeGuestTree } from '../build/run-guest-build';
import type { GuestExec } from '../builders/guest-exec';
import { buildImageRuntimeConfig } from '../derive-image-name';
import { readHeldImage } from '../read-held-image';
import { writeImageRow } from '../write-image-row';
import { buildPinnedOCIRef } from './build-pinned-oci-ref';
import { pickOCIGuestArch } from './pick-oci-guest-arch';
import { planRootfs } from './plan-rootfs';
import { readOciConfig } from './read-oci-config';
import { removeUnusedRootfs } from './remove-unused-rootfs';
import { writeImageConfig } from './write-image-config';
import { writeOciTree } from './write-oci-tree';
import type { WriteStreamedTreeOptions } from './write-streamed-tree';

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

  readonly startTar: WriteStreamedTreeOptions['startTar'];

  readonly countTreeBytes: WriteStreamedTreeOptions['countTreeBytes'];

  readonly startTimer: WriteStreamedTreeOptions['startTimer'];
}

interface GuestRootfs {
  readonly root: string;
  readonly digest: string;
  readonly arch: GuestArch;
  readonly config: unknown;
  readonly imageName: string;
  readonly ref: string;
  readonly signal: AbortSignal;
}

export function createImageWriter(deps: ImageWriterDeps): ImageWriter {
  const storageGate = deps.storageGate;
  const logger = getImpdLogger('image');
  const building = createSingleFlight<number>();

  const publishers = new Map<string, number>();
  const freshRootfs = new Set<string>();

  const guestRootfsLock = buildKeyedMutex();

  // 0700 because the tree's setuid and capability files are live while it is unpacked, and no
  // host user may reach them.
  const makeWorkDir = (): { work: string; root: string } => {
    const images = buildImagesDir(deps.config.dataDir);
    const work = join(images, `.build-${Bun.randomUUIDv7()}`);
    const root = join(work, 'root');

    mkdirSync(images, { recursive: true });
    mkdirSync(work, { mode: 0o700 });
    mkdirSync(root, { mode: 0o755 });

    return { work, root };
  };

  const writeRootfs = async (root: string, digest: string, ociConfig: unknown): Promise<number> => {
    writeImageConfig(root, JSON.stringify(buildImageRuntimeConfig(ociConfig)));

    const usage = await readTreeUsage(root);

    const plan = planRootfs(usage);

    await deps.storage.createImage(digest, async (directory) => {
      const image = join(directory, 'rootfs.ext4');

      await runChecked(['truncate', '-s', String(plan.bytes), image]);

      // the default features keep resize_inode, which an online grow needs
      await runChecked([
        'mkfs.ext4',
        '-q',
        '-F',
        '-L',
        'imp-root',
        ...(plan.inodes === null ? [] : ['-N', String(plan.inodes)]),
        '-d',
        root,
        image,
      ]);

      writeFileSync(join(directory, 'config.json'), JSON.stringify(ociConfig ?? {}, null, 2));
    });

    return readDiskUsage(buildImagePaths(deps.config.dataDir, digest).rootfs);
  };

  const createRootfsOnce = (digest: string, create: () => Promise<number>) =>
    building.run(digest, create);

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
    const digest = guest.digest;
    const rootfs = buildImagePaths(deps.config.dataDir, digest).rootfs;

    await holdPublisher(digest);

    try {
      guest.signal.throwIfAborted();

      const sizeBytes = await createRootfsOnce(digest, () => {
        if (existsSync(rootfs)) {
          return Promise.resolve(readDiskUsage(rootfs));
        }

        // A ZFS mount can fail after the rootfs is published, so the rootfs is marked before
        // the write and the cleanup still removes it.
        freshRootfs.add(digest);

        return writeRootfs(guest.root, digest, guest.config);
      });

      guest.signal.throwIfAborted();

      return await writeDockerImageRow(guest.imageName, guest.ref, digest, {
        sizeBytes,
        arch: guest.arch,
      });
    } finally {
      await releasePublisher(digest, guest.imageName);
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
      storageGate.join(async () => {
        const workDir = makeWorkDir();
        const root = workDir.root;

        try {
          const exported = await writeGuestTree({
            exec,
            root,
            limits: { maxBytes, maxFiles: deps.config.build.imageMaxFiles },
            signal,
            grow,
            startTar: deps.startTar,
            countTreeBytes: deps.countTreeBytes,
            startTimer: deps.startTimer,
          });

          return await writeGuestRootfsAndRow({
            root,
            digest: source.manifestDigest ?? exported.digest,

            // the builder boots on the host's own architecture
            arch: deps.config.guestArch,
            config: exported.config,
            imageName,
            ref: source.ref,
            signal,
          });
        } finally {
          rmSync(workDir.work, { recursive: true, force: true });
        }
      }),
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
      storageGate.join(async () => {
        const workDir = makeWorkDir();
        const root = workDir.root;

        try {
          await writeOciTree({
            ref: buildPinnedOCIRef(ref, image.digest),
            root,
            limits,
            signal,
            grow,
            runStreamed: deps.runStreamed,
            startTar: deps.startTar,
            countTreeBytes: deps.countTreeBytes,
            startTimer: deps.startTimer,
          });

          options.onFetched();

          return await writeGuestRootfsAndRow({
            root,
            digest: image.digest,
            arch,
            config: image.config,
            imageName,
            ref,
            signal: new AbortController().signal,
          });
        } finally {
          rmSync(workDir.work, { recursive: true, force: true });
        }
      }),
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

export function requireDockerImage(existing: ImageRecord | undefined): void {
  if (existing?.source === 'imp') {
    throw buildConflictError(
      'image',
      existing.name,
      `image ${existing.name} is a template; make it again from an imp, or pick another name`,
    );
  }
}

async function readTreeUsage(root: string): Promise<{ bytes: number; inodes: number }> {
  const bytes = await runChecked(['du', '-s', '-B1', root]);
  const inodes = await runChecked(['du', '-s', '--inodes', root]);

  return { bytes: parseDuCount(bytes), inodes: parseDuCount(inodes) };
}

/* @internal */
export function parseDuCount(stdout: string): number {
  const count = Number(stdout.split(/\s/u)[0]);

  if (!Number.isSafeInteger(count)) {
    throw new TypeError(`du printed ${stdout}`);
  }

  return count;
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
