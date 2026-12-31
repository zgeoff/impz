import { dirname } from 'node:path';
import { NameSchema, ProjectNameSchema, isProjectImpName } from '@impz/api';
import { isRecord } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type * as z from 'zod';
import type { ImpCopy } from '../../core/definition/export-imp';
import { parseCopy } from '../../core/definition/parse-copy';
import { isRefused } from '../../core/tables/refused';
import { ImpdError } from '../../platform/errors/impd-error';
import { BackupManifestSchema, SavedImagesSchema } from './backup-manifest';
import type { BackupManifest, HostPart, SavedImage } from './backup-manifest';
import { ABSENT_IMAGE } from './constants';
import { LegacyManifestSchema } from './legacy-manifest';
import { toBackupManifest } from './to-backup-manifest';
import type {
  LeftOutImp,
  RestorableDisk,
  RestorableImage,
  RestorableImp,
  SavedImageRef,
} from './types';

const VERSION = 2;

const HOST_PARTS: ReadonlySet<string> = new Set(['access', 'images', 'secrets']);

export interface RestoreManifest {
  readonly imps: readonly RestorableImp[];
  readonly images: readonly RestorableImage[];

  // left out for good, because each was made with backup off
  readonly excluded: readonly LeftOutImp[];

  // left out of this backup alone
  readonly skipped: BackupManifest['skipped'];

  // null when the backup holds no tokens and no definitions of secrets
  readonly access: { readonly secrets: HostPart; readonly tokens: HostPart } | null;

  // the copy of the database of a version 1 backup, the one place where it keeps tokens and secrets
  readonly legacyDatabase: { readonly path: string; readonly sizeBytes: number } | null;
}

// Reads the manifest of a backup of any version. A copy that this host can't read refuses the whole
// backup, because one impd wrote all of it.
export function parseBackupManifest(stored: unknown): RestoreManifest {
  const version = isRecord(stored) ? stored['version'] : undefined;

  if (typeof version === 'number' && version > VERSION) {
    throw new ImpdError('PRECONDITION_FAILED', {
      message: `the backup has version ${String(version)}, and this impd reads up to version ${String(VERSION)}: upgrade this host`,
    });
  }

  if (version === VERSION) {
    const manifest = requireValid(BackupManifestSchema.safeParse(stored));
    const unknown = Object.keys(manifest.hostParts).filter((name) => !HOST_PARTS.has(name));

    if (unknown.length > 0) {
      throw new ImpdError('PRECONDITION_FAILED', {
        message: `the backup has parts that this impd can't read (${unknown.join(', ')}): upgrade this host`,
      });
    }

    const secrets = manifest.hostParts['secrets'];
    const tokens = manifest.hostParts['access'];

    return {
      ...collectImps(manifest),
      access: secrets === undefined || tokens === undefined ? null : { secrets, tokens },
      legacyDatabase: null,
    };
  }

  const manifest = toBackupManifest(requireValid(LegacyManifestSchema.safeParse(stored)));

  return { ...collectImps(manifest), access: null, legacyDatabase: manifest.database };
}

function requireValid<Output>(result: z.ZodSafeParseResult<Output>): Output {
  if (result.success) {
    return result.data;
  }

  const issues = result.error.issues.map((issue) => `${issue.path.join('.')} ${issue.message}`);

  throw buildInvalidError(issues.join('; '));
}

function buildInvalidError(reason: string): ImpdError {
  return new ImpdError('BAD_REQUEST', {
    message: `the backup's manifest is not valid: ${reason}`,
  });
}

// What both versions say about imps, once version 1 has the form of version 2
interface SavedImps {
  readonly imps: readonly (Pick<BackupManifest['imps'][number], 'id'> & {
    readonly copy: unknown;
    readonly disk: RestorableDisk;
    readonly files: readonly RestorableDisk[];
  })[];
  readonly excluded: readonly LeftOutImp[];
  readonly skipped: BackupManifest['skipped'];
  readonly hostParts: Readonly<
    Record<string, { readonly value: unknown; readonly files: readonly RestorableDisk[] }>
  >;
}

function collectImps(
  manifest: SavedImps,
): Pick<RestoreManifest, 'imps' | 'images' | 'excluded' | 'skipped'> {
  const images = collectImages(manifest.hostParts['images']);

  return {
    images,
    imps: manifest.imps.map((imp) => toRestorableImp(imp, images)),
    excluded: manifest.excluded,
    skipped: manifest.skipped,
  };
}

function collectImages(part: SavedImps['hostParts'][string] | undefined): RestorableImage[] {
  if (part === undefined) {
    return [];
  }

  return requireValid(SavedImagesSchema.safeParse(part.value)).map((image) => {
    const disk = part.files.find((file) => file.id === image.filesID);

    if (disk === undefined) {
      throw buildInvalidError(`image ${image.name} has no disk`);
    }

    return toRestorableImage(image, disk);
  });
}

function toRestorableImage(image: SavedImage, disk: RestorableDisk): RestorableImage {
  return { ...image, directory: dirname(disk.path) };
}

function toRestorableImp(
  saved: SavedImps['imps'][number],
  images: readonly RestorableImage[],
): RestorableImp {
  const copy = parseCopy('kept', { json: saved.copy });

  if (isRefused(copy)) {
    throw new ImpdError('PRECONDITION_FAILED', {
      message: `imp ${saved.id} of the backup can't be read, as when a newer impd wrote it: upgrade this host`,
    });
  }

  const name = copy.definition.name;
  const project = copy.definition.project;

  if (
    !NameSchema.safeParse(name).success ||
    !ProjectNameSchema.nullable().safeParse(project).success ||
    (project !== null && !isProjectImpName(name))
  ) {
    throw buildInvalidError(`imp ${saved.id} has the name ${name} in the project ${project}`);
  }

  const list = copy.parts.checkpoints?.list ?? [];

  if (
    list.length !== saved.files.length ||
    list.some((checkpoint, index) => checkpoint.files !== saved.files[index]?.id)
  ) {
    throw buildInvalidError(`imp ${saved.id} names other checkpoints than those with a disk`);
  }

  return {
    id: saved.id,
    name,
    project,
    servicePorts: copy.definition.servicePorts,
    copy,
    image: pickImageRef(copy, images),
    disk: saved.disk,
    checkpoints: list.map((checkpoint, index) => {
      const disk = saved.files[index];

      invariant(disk);

      return { label: checkpoint.label, disk };
    }),
  };
}

function pickImageRef(copy: ImpCopy<'kept'>, images: readonly RestorableImage[]): SavedImageRef {
  if (copy.left.some((left) => left.what === ABSENT_IMAGE.what)) {
    return { kind: 'absent' };
  }

  const saved = images.find((image) => image.name === copy.definition.imageName);

  return saved === undefined ? { kind: 'missing' } : { kind: 'saved', digest: saved.digest };
}
