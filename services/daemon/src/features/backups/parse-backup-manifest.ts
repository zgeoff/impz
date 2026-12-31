import { NameSchema, ProjectNameSchema, isProjectImpName } from '@impz/api';
import { isRecord } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type * as z from 'zod';
import type { ImpCopy } from '../../core/definition/export-imp';
import type { HostPart, SavedHostPart } from '../../core/definition/host-part';
import { parseCopy } from '../../core/definition/parse-copy';
import { isRefused } from '../../core/tables/refused';
import type { Json } from '../../core/tables/types';
import { ImpdError } from '../../platform/errors/impd-error';
import { BackupManifestSchema } from './backup-manifest';
import type { BackupManifest } from './backup-manifest';
import { ABSENT_IMAGE } from './constants';
import { LegacyManifestSchema } from './legacy-manifest';
import { toBackupManifest } from './to-backup-manifest';
import type {
  BackupHostParts,
  LeftOutImp,
  RestorableDisk,
  RestorableImp,
  SavedImageRef,
  SavedImages,
} from './types';

const VERSION = 2;

export interface RestoreManifest {
  readonly imps: readonly RestorableImp[];
  readonly images: SavedImages;

  // the files that the parts of the host name
  readonly partFiles: readonly RestorableDisk[];

  // what the other parts of the host saved, by name
  readonly partValues: Readonly<Record<string, Json>>;

  // left out for good, because each was made with backup off
  readonly excluded: readonly LeftOutImp[];

  // left out of this backup alone
  readonly skipped: BackupManifest['skipped'];

  // the copy of the database of a version 1 backup, the one place where it keeps tokens and secrets
  readonly legacyDatabase: { readonly path: string; readonly sizeBytes: number } | null;
}

// Reads the manifest of a backup of any version. A copy that this host can't read refuses the whole
// backup, because one impd wrote all of it.
export function parseBackupManifest(stored: unknown, hostParts: BackupHostParts): RestoreManifest {
  const version = isRecord(stored) ? stored['version'] : undefined;

  if (typeof version === 'number' && version > VERSION) {
    throw new ImpdError('PRECONDITION_FAILED', {
      message: `the backup has version ${String(version)}, and this impd reads up to version ${String(VERSION)}: upgrade this host`,
    });
  }

  if (version === VERSION) {
    const manifest = requireValid(BackupManifestSchema.safeParse(stored));

    const known = new Set([hostParts.images, ...hostParts.others].map((part) => part.name));

    const unknown = Object.keys(manifest.hostParts).filter((name) => !known.has(name));

    if (unknown.length > 0) {
      throw new ImpdError('PRECONDITION_FAILED', {
        message: `the backup has parts that this impd can't read (${unknown.join(', ')}): upgrade this host`,
      });
    }

    return { ...collectImps(manifest, hostParts), legacyDatabase: null };
  }

  const manifest = toBackupManifest(requireValid(LegacyManifestSchema.safeParse(stored)));

  return { ...collectImps(manifest, hostParts), legacyDatabase: manifest.database };
}

// Every part is read before a restore changes anything.
export function requireReadablePart<Saved extends SavedHostPart>(
  part: HostPart<Saved>,
  value: Json,
): Saved {
  const saved = part.parse(value);

  if (saved === null) {
    throw new ImpdError('PRECONDITION_FAILED', {
      message: `the part ${part.name} of the backup can't be read, as when a newer impd wrote it: upgrade this host`,
    });
  }

  return saved;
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
    Record<string, { readonly value: Json; readonly files: readonly RestorableDisk[] }>
  >;
}

function collectImps(
  manifest: SavedImps,
  hostParts: BackupHostParts,
): Omit<RestoreManifest, 'legacyDatabase'> {
  const parts = Object.entries(manifest.hostParts);
  const value = manifest.hostParts[hostParts.images.name]?.value ?? [];
  const images = requireReadablePart(hostParts.images, value);

  return {
    images,
    partFiles: parts.flatMap(([, part]) => part.files),
    partValues: Object.fromEntries(
      parts
        .filter(([name]) => name !== hostParts.images.name)
        .map(([name, part]) => [name, part.value]),
    ),
    imps: manifest.imps.map((imp) => toRestorableImp(imp, images)),
    excluded: manifest.excluded,
    skipped: manifest.skipped,
  };
}

function toRestorableImp(saved: SavedImps['imps'][number], images: SavedImages): RestorableImp {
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

function pickImageRef(copy: ImpCopy<'kept'>, images: SavedImages): SavedImageRef {
  if (copy.left.some((left) => left.what === ABSENT_IMAGE.what)) {
    return { kind: 'absent' };
  }

  const image = images.images.find((each) => each.name === copy.definition.imageName);

  return image === undefined ? { kind: 'missing' } : { kind: 'saved', image };
}
