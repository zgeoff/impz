import { dirname, join } from 'node:path';
import type { BackupRestore } from '@impz/api';
import type { FetchFiles } from '../../core/definition/host-part';
import type { Left } from '../../core/definition/types';
import type { Log } from '../../core/tables/types';
import type { FailedImp } from './pick-restore-work';
import type { Restic, ResticSnapshot } from './restic';
import type { RestorableImp, RestoreManifest, SavedPart } from './types';

const MISSING_IMAGE = 'the backup holds no copy of it';

type RestoredAccess = NonNullable<BackupRestore['database']>;

interface HostPartsRestoreOptions {
  readonly point: Pick<ResticSnapshot, 'id'>;
  readonly base: string;
  readonly manifest: Pick<RestoreManifest, 'images' | 'imageFiles'>;

  // the imps that the restore makes
  readonly imps: readonly Pick<RestorableImp, 'copy' | 'image'>[];

  // the parts without files, in a restore of the whole host; null in a restore of one imp, which
  // brings back only the image of that imp
  readonly parts: readonly SavedPart[] | null;

  // once it is aborted, nothing more is brought back
  readonly signal: AbortSignal | undefined;
}

interface HostPartsRestoreDeps {
  readonly restic: Pick<Restic, 'restore'>;
  readonly log: Pick<Log, 'info'>;
}

interface RestoredHostParts {
  // the images that could not come back
  readonly failed: readonly FailedImp[];

  // null in a restore of one imp
  readonly access: RestoredAccess | null;
}

// Brings back what a host has besides imps, before the imps that need it: the images, then the
// secrets, then the tokens.
export async function runHostPartsRestore(
  deps: HostPartsRestoreDeps,
  options: HostPartsRestoreOptions,
): Promise<RestoredHostParts> {
  const writeFiles: FetchFiles = async (id, folder) => {
    const file = options.manifest.imageFiles.find((each) => each.id === id);

    if (file === undefined) {
      throw new Error(MISSING_IMAGE);
    }

    await deps.restic.restore(options.point.id, join(options.base, dirname(file.path)), folder);
  };

  const failed = await runImagesRestore(options, writeFiles);

  // a cancel during an image's download reads as a failure of that image
  options.signal?.throwIfAborted();

  const access =
    options.parts === null
      ? null
      : await runAccessRestore(options.parts, writeFiles, options.signal);

  // none while the backup holds no such part
  if (access !== null && options.parts?.length !== 0) {
    deps.log.info('restored {tokens} tokens and {secrets} secrets from {id}', {
      tokens: String(access.tokens.length),
      secrets: String(access.secrets.length),
      id: options.point.id,
    });
  }

  return { failed, access };
}

// An imp's disk is whole without its image, so no image that fails stops the restore.
async function runImagesRestore(
  options: HostPartsRestoreOptions,
  writeFiles: FetchFiles,
): Promise<FailedImp[]> {
  const images = options.manifest.images;

  const left = new Map<string, Left>();

  // every image under every name it had, also those that no imp uses
  const report = options.parts === null ? { left: [] } : await images.restore(writeFiles);

  for (const each of report.left) {
    left.set(each.what, each);
  }

  for (const imp of options.imps) {
    if (imp.image.kind === 'missing') {
      const name = imp.copy.definition.imageName;

      left.set(name, { what: name, why: MISSING_IMAGE });
    }

    if (imp.image.kind === 'saved' && options.parts === null) {
      const missed = await images.restoreImage(imp.image.image, writeFiles);

      for (const each of missed) {
        left.set(each.what, each);
      }
    }
  }

  return [...left.values()].map((each) => ({
    imp: each.what,
    reason: `image ${each.what}: ${each.why}`,
  }));
}

async function runAccessRestore(
  parts: readonly SavedPart[],
  writeFiles: FetchFiles,
  signal: AbortSignal | undefined,
): Promise<RestoredAccess> {
  if (parts.length === 0) {
    return {
      tokens: [],
      secrets: [],
      skipped: [
        {
          name: 'tokens and secrets',
          reason:
            'the backup holds none, because its host had IMP_BACKUP_DATABASE off; make each one again',
        },
      ],
    };
  }

  const restored = new Map<string, readonly string[]>();

  const left: Left[] = [];

  for (const part of parts) {
    signal?.throwIfAborted();

    const report = await part.saved.restore(writeFiles);

    restored.set(part.name, report.restored);
    left.push(...report.left);
  }

  return {
    tokens: [...(restored.get('access') ?? [])],
    secrets: [...(restored.get('secrets') ?? [])],
    skipped: left.map((each) => ({ name: each.what, reason: each.why })),
  };
}
