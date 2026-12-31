import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { removePartialDatabaseCopies } from '../../platform/db/write-database-copy';
import { TEMPLATE_PLACEHOLDER_NAME } from './constants';

export interface ImpPaths {
  readonly impId: string;
  readonly directory: string;
  readonly disk: string;
  readonly snapshotDir: string;
  readonly vmstate: string;
  readonly memFile: string;
  readonly memTouched: string;
  readonly snapshotMeta: string;

  // sits outside the snapshot directory, which a cold boot clears
  readonly vmIdentity: string;
  readonly checkpointsDir: string;
  readonly sessionLogsDir: string;
}

export interface ImagePaths {
  readonly directory: string;
  readonly rootfs: string;
  readonly config: string;
}

const DATA_DIRS = ['db', 'system', 'images', 'imps'] as const;

export function createDataDirs(dataDir: string): void {
  for (const name of DATA_DIRS) {
    mkdirSync(join(dataDir, name), { recursive: true });
  }
}

export function removeStartupStaging(dataDir: string): void {
  // a start of impd runs no image write, so any tar here is one that a crash left
  rmSync(buildImageTarsDir(dataDir), { recursive: true, force: true });

  // a copy that a crash left half scrubbed still holds the ticket secrets
  removePartialDatabaseCopies(dataDir);
}

export function buildImpsDir(dataDir: string): string {
  return join(dataDir, 'imps');
}

export function buildArtifactsDir(dataDir: string): string {
  return join(dataDir, 'artifacts');
}

// The folder of the boot templates: the shared placeholder drive, the files of each template that an
// older impd built, and a work folder for each build.
export function buildTemplatesDir(dataDir: string): string {
  return join(dataDir, 'templates');
}

export function buildTemplatePlaceholderPath(dataDir: string): string {
  return join(buildTemplatesDir(dataDir), TEMPLATE_PLACEHOLDER_NAME);
}

// the folder that a template build's work lives in, which holds its snapshot folder and its run folder
export function buildTemplateWorkDirectory(dataDir: string, buildId: string): string {
  return join(buildTemplatesDir(dataDir), `.build-${buildId}`);
}

export function buildTemplateStageDirectory(dataDir: string, buildId: string): string {
  return join(buildTemplateWorkDirectory(dataDir, buildId), 'snapshot');
}

export function buildImagesDir(dataDir: string): string {
  return join(dataDir, 'images');
}

export function toDigestHex(digest: string): string {
  return digest.replace(/^sha256:/u, '');
}

export function buildImpPaths(dataDir: string, impId: string): ImpPaths {
  const directory = join(buildImpsDir(dataDir), impId);

  return {
    impId,
    directory,
    disk: join(directory, 'disk.ext4'),
    ...buildSnapshotPaths(join(directory, 'snapshot')),
    vmIdentity: join(directory, 'vm.json'),
    checkpointsDir: join(directory, 'checkpoints'),
    sessionLogsDir: join(directory, 'session-logs'),
  };
}

export function buildWatchdogSlot(impDir: string): SnapshotPaths {
  return buildSnapshotPaths(join(impDir, 'watchdog'));
}

export type SnapshotPaths = Readonly<ReturnType<typeof buildSnapshotPaths>>;

export function buildSnapshotPaths(snapshotDir: string) {
  return {
    snapshotDir,
    vmstate: join(snapshotDir, 'vmstate'),
    memFile: join(snapshotDir, 'mem'),

    // the blocks that the page handler served before this memory file's sleep
    memTouched: join(snapshotDir, 'mem.touched'),
    snapshotMeta: join(snapshotDir, 'meta.json'),
  };
}

export function buildImagePaths(dataDir: string, digest: string): ImagePaths {
  const directory = join(buildImagesDir(dataDir), toDigestHex(digest));

  return {
    directory,
    rootfs: join(directory, 'rootfs.ext4'),
    config: join(directory, 'config.json'),
  };
}

// the root filesystem tars of image adds and builds, which the create operation reads
export function buildImageTarsDir(dataDir: string): string {
  return join(dataDir, 'image-tars');
}

export function buildUploadsDir(dataDir: string): string {
  return join(dataDir, 'uploads');
}

export function buildSystemDrivesDir(dataDir: string): string {
  return join(dataDir, 'system', 'drives');
}

export function buildSystemDrivePath(dataDir: string, sha256: string): string {
  return join(buildSystemDrivesDir(dataDir), `${sha256}.squashfs`);
}

export function buildBackupPaths(dataDir: string) {
  const directory = join(dataDir, 'backup');

  return {
    directoryPath: directory,
    tree: join(directory, 'tree'),
    cache: join(directory, 'cache'),
    state: join(directory, 'state.json'),
    copies: join(directory, 'copies.json'),
    restoreDir: join(directory, 'restore'),
  };
}

export const BACKUP_TREE = {
  manifest: 'manifest.json',

  // alone in its directory, since restic restores a directory at a time
  database: join('database', 'impd.sqlite'),
  buildImpDir: (impId: string) => join('imps', impId),
  buildDisk: (impId: string) => join('imps', impId, 'disk', 'rootfs.ext4'),
  buildCheckpointDisk: (impId: string, checkpointId: string) =>
    join('imps', impId, 'checkpoints', checkpointId, 'rootfs.ext4'),
  buildImageDir: (digest: string) => join('images', toDigestHex(digest)),
};
