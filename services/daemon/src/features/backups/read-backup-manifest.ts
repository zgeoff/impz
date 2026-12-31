import { statSync } from 'node:fs';
import { join } from 'node:path';
import { exportImp } from '../../core/definition/export-imp';
import type { Left } from '../../core/definition/types';
import type { ImageArtifactRecord } from '../../platform/db/create-image';
import { buildDigestTag } from '../../vm/storage/build-digest-tag';
import { BACKUP_TREE } from '../../vm/storage/build-imp-paths';
import type { BackupTree } from '../../vm/storage/storage-backend';
import { BackupManifestSchema } from './backup-manifest';
import type { BackupManifest, HostPart, SavedDisk } from './backup-manifest';
import { ABSENT_IMAGE } from './constants';
import type { AccessParts } from './read-access-parts';
import type { BackupImp } from './read-backup-imp';

export interface CapturedDisk {
  readonly id: string;

  // the state of the imp when its disk was copied
  readonly state: string;
  readonly needsNewIdentity: boolean;
  readonly isSynced: boolean;
  readonly createdAtMs: number;
}

export interface BackupImage extends Pick<
  ImageArtifactRecord,
  | 'arch'
  | 'createdAt'
  | 'digest'
  | 'id'
  | 'ref'
  | 'sizeBytes'
  | 'source'
  | 'sourceImpID'
  | 'storageKey'
> {
  readonly name: string;
}

export interface ArchivedImp {
  readonly imp: BackupImp;
  readonly disk: CapturedDisk;
}

interface BackupContents {
  // the files that are up for the upload, and the folder they are in
  readonly tree: Pick<BackupTree, 'checkpointIds' | 'imageDigests' | 'impIds'>;
  readonly treePath: string;

  // by the ID of the imp
  readonly archived: ReadonlyMap<string, ArchivedImp>;
  readonly images: readonly BackupImage[];
  readonly excluded: BackupManifest['excluded'];
  readonly skipped: BackupManifest['skipped'];

  // null when the host keeps its secrets and tokens out of its backups
  readonly access: AccessParts | null;
  readonly database: BackupManifest['database'];
}

// Describes the files that are up. An image or a checkpoint whose files are gone is left out.
export function readBackupManifest(contents: BackupContents): BackupManifest {
  const images = contents.images.filter((image) => contents.tree.imageDigests.has(image.digest));

  return BackupManifestSchema.parse({
    version: 2,
    imps: [...contents.archived]
      .filter(([id]) => contents.tree.impIds.has(id))
      .map(([id, archived]) => readSavedImp(contents, images, id, archived)),
    excluded: contents.excluded,
    skipped: contents.skipped,
    hostParts: {
      images: readImagesPart(contents.treePath, images),
      ...(contents.access !== null && {
        secrets: contents.access.secrets,
        access: contents.access.tokens,
      }),
    },
    database: contents.database,
  });
}

function readSavedImp(
  contents: BackupContents,
  images: readonly BackupImage[],
  id: string,
  archived: ArchivedImp,
): BackupManifest['imps'][number] {
  const imp = archived.imp;
  const disk = archived.disk;
  const path = BACKUP_TREE.buildDisk(id);
  const saved = imp.checkpoints.filter((each) => contents.tree.checkpointIds.has(each.id));
  const gone = imp.checkpoints.filter((each) => !contents.tree.checkpointIds.has(each.id));
  const left: Left[] = [...imp.left];
  const digest = imp.image?.digest ?? imp.definition.imageDigest;
  const ownFiles = images.filter((image) => image.id === imp.image?.id);

  // an image that was removed and then added again has files with another ID and the same digest
  const ownImages =
    ownFiles.length > 0 ? ownFiles : images.filter((image) => image.digest === digest);

  if (imp.image === undefined && ownImages.length === 0) {
    left.push(ABSENT_IMAGE);
  }

  if (gone.length > 0) {
    left.push({
      what: 'checkpoints',
      why: `The host had lost the files of ${gone.map((each) => each.id).join(', ')}.`,
    });
  }

  const copy = exportImp(
    'kept',
    {
      ...imp.definition,
      imageName: pickImageName(imp, ownImages, images),
      needsNewIdentity: disk.needsNewIdentity,
    },
    {
      ...imp.parts,
      checkpoints: {
        pins: 0,
        list: saved.map((checkpoint) => ({ files: checkpoint.id, label: checkpoint.label })),
      },
    },
    left,
  );

  return {
    id,
    copy: copy.toJson(),
    state: disk.state,
    isSynced: disk.isSynced,
    disk: {
      id: disk.id,
      path,
      origin: id,
      wasPending: disk.needsNewIdentity,
      diskBytes: imp.definition.diskBytes,
      usedBytes: readUsedBytes(contents.treePath, path),
      createdAtMs: disk.createdAtMs,
    },
    files: saved.map((checkpoint) => {
      const file = BACKUP_TREE.buildCheckpointDisk(id, checkpoint.id);

      return {
        id: checkpoint.id,
        path: file,
        origin: checkpoint.identity?.origin ?? null,
        wasPending: checkpoint.identity?.wasPending ?? false,
        diskBytes: checkpoint.diskBytes,
        usedBytes: readUsedBytes(contents.treePath, file),
        createdAtMs: checkpoint.createdAt.getTime(),
      };
    }),
  };
}

// The name that the part of images gives the image an imp was made from
function pickImageName(
  imp: BackupImp,
  ownImages: readonly BackupImage[],
  images: readonly BackupImage[],
): string {
  const own = imp.definition.imageName;
  const named = ownImages.find((image) => image.name === own) ?? ownImages[0];

  if (named !== undefined) {
    return named.name;
  }

  // the name can have gone to another image, which this imp wasn't made from
  return images.some((image) => image.name === own)
    ? `image-${buildDigestTag(imp.definition.imageDigest)}`
    : own;
}

function readUsedBytes(treePath: string, path: string): number {
  return statSync(join(treePath, path)).blocks * 512;
}

function readImagesPart(treePath: string, images: readonly BackupImage[]): HostPart {
  // two names of one image share its files
  const files = new Map<string, SavedDisk>();

  for (const image of images) {
    const path = join(BACKUP_TREE.buildImageDir(image.digest), 'rootfs.ext4');

    files.set(image.id, {
      id: image.id,
      path,
      origin: image.sourceImpID,
      wasPending: false,
      diskBytes: statSync(join(treePath, path)).size,
      usedBytes: readUsedBytes(treePath, path),
      createdAtMs: image.createdAt.getTime(),
    });
  }

  return {
    value: images.map((image) => ({
      filesID: image.id,
      name: image.name,
      ref: image.ref,
      digest: image.digest,
      source: image.source,
      sourceImp: image.sourceImpID,
      arch: image.arch,
      sizeBytes: image.sizeBytes,
    })),
    files: [...files.values()],
  };
}
