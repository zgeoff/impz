import { mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { GuestArch } from '@impz/api';
import type { CommandRunner, StreamedRunner } from '@impz/shared/commands/types';
import type { Clock } from '@zgeoff/std';
import { buildImageConflict } from '../build-image-conflict';
import { ImageError } from '../image-error';
import { requireHostArch } from '../require-host-arch';
import type { GuestExec, ImageRecord, ImageStore, ImageWrites } from '../types';
import { buildPinnedOCIRef } from './build-pinned-oci-ref';
import { pickOCIGuestArch } from './pick-oci-guest-arch';
import { readOciConfig } from './read-oci-config';
import { writeGuestTar } from './write-guest-tar';
import { writeOciTar } from './write-oci-tar';
import type { WriteStreamedTarOptions } from './write-streamed-tar';

interface BuilderImageOptions {
  readonly signal: AbortSignal;

  readonly onFetched: () => void;
}

interface GuestImageSource {
  readonly ref: string;
  readonly check: (queries: ImageWrites['queries']) => Promise<void>;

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
}

interface StagedTar {
  readonly digest: string;
  readonly config: unknown;
}

interface ImageWrite extends StagedTar {
  readonly name: string;
  readonly ref: string;
  readonly arch: GuestArch;
  readonly tarPath: string;
  readonly isBuilder: boolean;
  readonly check?: GuestImageSource['check'];
  readonly withTarRoomCredit: <T>(write: () => Promise<T>) => Promise<T>;
}

// runs work that has written that many bytes of the room it holds
type WithRoomCredit = <T>(writtenBytes: number, work: () => Promise<T>) => Promise<T>;

// Holds disk room that grows with the task, and lets go of it when the task ends.
type WithGrowingRoom = <T>(
  task: (
    grow: (totalBytes: number, writtenBytes: number) => Promise<void>,
    withRoomCredit: WithRoomCredit,
  ) => Promise<T>,
) => Promise<T>;

export interface ImageWriterDeps {
  readonly config: {
    readonly storageBackend: 'xfs' | 'zfs';
    readonly guestArch: GuestArch;
    readonly build: {
      readonly image: string;
      readonly imageMaxBytes: number;
      readonly imageMaxFiles: number;
    };
  };

  // the folder of the tars, which a start of impd empties
  readonly tarsDir: string;
  readonly store: Pick<ImageStore, 'readImageByName' | 'updateImageUse'>;
  readonly writeArtifact: (write: Readonly<ImageWrite>) => Promise<ImageRecord>;

  readonly diskBudget: { readonly withGrowingRoom: WithGrowingRoom };

  readonly clock: Pick<Clock, 'now'>;

  readonly runStreamed: StreamedRunner;

  readonly runCommand: CommandRunner;

  readonly startTar: WriteStreamedTarOptions['startTar'];

  readonly countTreeBytes: WriteStreamedTarOptions['countTreeBytes'];

  readonly startTimer: WriteStreamedTarOptions['startTimer'];
}

interface GuestRootfs {
  // streams the image's tar to the file, and says what the stream held
  readonly writeTar: (tarPath: string) => Promise<StagedTar>;
  readonly arch: GuestArch;
  readonly imageName: string;
  readonly ref: string;
  readonly signal: AbortSignal;
  readonly isBuilder: boolean;
  readonly check?: GuestImageSource['check'];
}

export function createImageWriter(deps: ImageWriterDeps): ImageWriter {
  // ZFS reports a 512-byte dnode slot in the file's blocks before it reduces available space.
  const dnodeSectors = deps.config.storageBackend === 'zfs' ? 1 : 0;

  // The tar is written outside the artifact's stage, where the create operation reads it, and goes
  // when the write ends. A start of impd removes the tars that a crash left.
  const writeGuestRootfsAndArtifact = async (
    guest: Readonly<GuestRootfs>,
    withRoomCredit: WithRoomCredit,
  ): Promise<ImageRecord> => {
    const tarPath = join(deps.tarsDir, `${Bun.randomUUIDv7()}.tar`);

    mkdirSync(deps.tarsDir, { recursive: true });
    writeFileSync(tarPath, '', { mode: 0o600 });

    try {
      const staged = await guest.writeTar(tarPath);

      guest.signal.throwIfAborted();

      // The use goes in before the read, so an image eviction either sees it and keeps the row, or
      // removed the row first and the read finds nothing.
      await deps.store.updateImageUse('name', [guest.imageName], deps.clock.now());

      const existing = await deps.store.readImageByName(guest.imageName);

      requireDockerImage(existing);

      return await deps.writeArtifact({
        ...staged,
        name: guest.imageName,
        ref: guest.ref,
        arch: guest.arch,
        tarPath,
        isBuilder: guest.isBuilder,
        ...(guest.check === undefined ? {} : { check: guest.check }),
        withTarRoomCredit: (write) =>
          withRoomCredit(Math.max(0, statSync(tarPath).blocks - dnodeSectors) * 512, write),
      });
    } finally {
      rmSync(tarPath, { force: true });
    }
  };

  const writeGuestImage = (
    exec: GuestExec,
    imageName: string,
    source: Readonly<GuestImageSource>,
    signal: AbortSignal,
  ): Promise<ImageRecord> => {
    const maxBytes = deps.config.build.imageMaxBytes;

    return deps.diskBudget.withGrowingRoom((grow, withRoomCredit) =>
      writeGuestRootfsAndArtifact(
        {
          writeTar: async (tarPath) => {
            const exported = await writeGuestTar({
              exec,
              tarPath,
              limits: { maxBytes, maxFiles: deps.config.build.imageMaxFiles },
              signal,
              grow,
              run: deps.runCommand,
              startTar: deps.startTar,
              countTreeBytes: deps.countTreeBytes,
              startTimer: deps.startTimer,
            });

            return {
              digest: source.manifestDigest ?? exported.digest,
              config: exported.config,
            };
          },

          // the builder boots on the host's own architecture
          arch: deps.config.guestArch,
          imageName,
          ref: source.ref,
          signal,
          isBuilder: false,
          check: source.check,
        },
        withRoomCredit,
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

    return deps.diskBudget.withGrowingRoom((grow, withRoomCredit) =>
      writeGuestRootfsAndArtifact(
        {
          writeTar: async (tarPath) => {
            await writeOciTar({
              ref: buildPinnedOCIRef(ref, image.digest),
              tarPath,
              limits,
              signal,
              grow,
              runStreamed: deps.runStreamed,
              run: deps.runCommand,
              startTar: deps.startTar,
              countTreeBytes: deps.countTreeBytes,
              startTimer: deps.startTimer,
            });

            options.onFetched();

            return { digest: image.digest, config: image.config };
          },
          arch,
          imageName,
          ref,
          signal: new AbortController().signal,
          isBuilder: true,
        },
        withRoomCredit,
      ),
    );
  };

  return { createBuilderImage, writeGuestImage };
}

function requireDockerImage(existing: ImageRecord | undefined): void {
  if (existing?.source === 'imp') {
    throw buildImageConflict(
      existing.name,
      `image ${existing.name} is a template; make it again from an imp, or pick another name`,
    );
  }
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
    throw new ImageError('BAD_REQUEST', {
      message: `the builder image ${ref} is for ${architecture}, which impd does not boot`,
    });
  }

  requireHostArch(`the builder image ${ref}`, arch, host);

  return arch;
}
