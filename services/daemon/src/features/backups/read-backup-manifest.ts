import { statSync } from 'node:fs';
import { join } from 'node:path';
import { exportImp } from '../../core/definition/export-imp';
import type { Left } from '../../core/definition/types';
import { BackupManifestSchema } from './backup-manifest';
import type { BackupManifest, SavedDisk } from './backup-manifest';
import { ABSENT_IMAGE } from './constants';
import type { BackupImp } from './read-backup-imp';
import type { BackupPorts, BackupTree, HeldHostParts, HeldPartFile, SavedImage } from './types';

export interface CapturedDisk {
  readonly id: string;

  // the state of the imp when its disk was copied
  readonly state: string;
  readonly needsNewIdentity: boolean;
  readonly isSynced: boolean;
  readonly createdAtMs: number;
}

export interface ArchivedImp {
  readonly imp: BackupImp;
  readonly disk: CapturedDisk;
}

interface BackupContents extends Pick<BackupPorts, 'buildDigestTag' | 'layout'> {
  // the files that are up for the upload, and the folder they are in
  readonly tree: Pick<BackupTree, 'checkpointIds' | 'imageDigests' | 'impIds'>;
  readonly treePath: string;

  // by the ID of the imp
  readonly archived: ReadonlyMap<string, ArchivedImp>;
  readonly host: HeldHostParts;
  readonly excluded: BackupManifest['excluded'];
  readonly skipped: BackupManifest['skipped'];
  readonly database: BackupManifest['database'];
}

// Describes the files that are up. A part still names the files that the host has lost, so a restore
// can say what it could not bring back.
export function readBackupManifest(contents: BackupContents): BackupManifest {
  return BackupManifestSchema.parse({
    version: 2,
    imps: [...contents.archived]
      .filter(([id]) => contents.tree.impIds.has(id))
      .map(([id, archived]) => readSavedImp(contents, id, archived)),
    excluded: contents.excluded,
    skipped: contents.skipped,
    hostParts: Object.fromEntries(
      Object.entries(contents.host.parts).map(([name, part]) => [
        name,
        {
          value: part.value,
          files: part.files
            .filter((file) => contents.tree.imageDigests.has(file.digest))
            .map((file) => readPartDisk(contents, file)),
        },
      ]),
    ),
    database: contents.database,
  });
}

function readSavedImp(
  contents: BackupContents,
  id: string,
  archived: ArchivedImp,
): BackupManifest['imps'][number] {
  const images = contents.host.images;
  const imp = archived.imp;
  const disk = archived.disk;
  const path = contents.layout.buildDisk(id);
  const saved = imp.checkpoints.filter((each) => contents.tree.checkpointIds.has(each.id));
  const gone = imp.checkpoints.filter((each) => !contents.tree.checkpointIds.has(each.id));
  const left: Left[] = [...imp.left];
  const digest = imp.image?.digest ?? imp.definition.imageDigest;
  const ownFiles = images.filter((image) => image.filesID === imp.image?.id);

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
      imageName: pickImageName(contents, imp, ownImages),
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
      const file = contents.layout.buildCheckpointDisk(id, checkpoint.id);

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
  contents: Pick<BackupContents, 'buildDigestTag' | 'host'>,
  imp: BackupImp,
  ownImages: readonly SavedImage[],
): string {
  const own = imp.definition.imageName;
  const named = ownImages.find((image) => image.name === own) ?? ownImages[0];

  if (named !== undefined) {
    return named.name;
  }

  // the name can have gone to another image, which this imp wasn't made from
  return contents.host.images.some((image) => image.name === own)
    ? `image-${contents.buildDigestTag(imp.definition.imageDigest)}`
    : own;
}

function readUsedBytes(treePath: string, path: string): number {
  return statSync(join(treePath, path)).blocks * 512;
}

function readPartDisk(
  contents: Pick<BackupContents, 'layout' | 'treePath'>,
  file: HeldPartFile,
): SavedDisk {
  const treePath = contents.treePath;
  const path = join(contents.layout.buildImageDir(file.digest), 'rootfs.ext4');

  return {
    id: file.id,
    path,
    origin: file.origin,

    // an imp made from an image gets an identity of its own, whatever its source still owed
    wasPending: false,
    diskBytes: statSync(join(treePath, path)).size,
    usedBytes: readUsedBytes(treePath, path),
    createdAtMs: file.createdAtMs,
  };
}
