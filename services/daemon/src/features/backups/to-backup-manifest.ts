import { join } from 'node:path';
import { isRefused } from '../../core/tables/refused';
import { BackupError } from './backup-error';
import { ABSENT_IMAGE } from './constants';
import type { LegacyImp, LegacyManifest } from './legacy-manifest';
import type { BackupPorts, RestorableDisk } from './types';

type ManifestPorts = Pick<BackupPorts, 'buildDigestTag' | 'copies'>;

// Turns a manifest of version 1 into the form of version 2, so that one reader restores both. What
// version 1 never recorded is null.
export function toBackupManifest(legacy: LegacyManifest, ports: ManifestPorts) {
  const createdAtMs = legacy.createdAt.getTime();

  return {
    imps: legacy.imps.map((imp) => ({
      ...toSavedImp(legacy, imp),
      copy: toCopyJson(legacy, imp, ports),
    })),
    excluded: legacy.excluded.map((imp) => ({ id: imp.id, project: imp.project, name: imp.name })),
    skipped: [],
    hostParts: {
      images: {
        value: legacy.images.map((image) => ({
          filesID: image.digest,
          name: image.name,
          ref: image.ref,
          digest: image.digest,
          source: image.source,
          sourceImp: null,
          arch: image.arch,
          sizeBytes: image.sizeBytes,
        })),
        files: legacy.images.map((image) => ({
          id: image.digest,
          path: join(image.dir, 'rootfs.ext4'),
          origin: null,
          wasPending: false,
          diskBytes: image.sizeBytes,
          usedBytes: null,
          createdAtMs,
        })),
      },
    },
    database:
      legacy.database === null
        ? null
        : { path: legacy.database.file, sizeBytes: legacy.database.sizeBytes },
  };
}

function toSavedImp(legacy: LegacyManifest, imp: LegacyImp) {
  const disk: RestorableDisk = {
    id: imp.id,
    path: imp.disk,
    origin: imp.id,
    wasPending: imp.identityResetPending,
    diskBytes: imp.diskBytes,
    usedBytes: imp.usedBytes ?? null,
    createdAtMs: legacy.createdAt.getTime(),
  };

  const files = imp.checkpoints.map((checkpoint): RestorableDisk => ({
    id: checkpoint.id,
    path: checkpoint.disk,
    origin: checkpoint.identity?.origin ?? null,
    wasPending: checkpoint.identity?.wasPending ?? imp.identityResetPending,
    diskBytes: checkpoint.diskBytes,
    usedBytes: checkpoint.usedBytes ?? null,
    createdAtMs: checkpoint.createdAt.getTime(),
  }));

  return {
    id: imp.id,
    state: imp.state,
    isSynced: imp.synced,
    disk,
    files,
  };
}

function toCopyJson(legacy: LegacyManifest, imp: LegacyImp, ports: ManifestPorts) {
  const { absentImageName, ...fields } = imp;

  const saved =
    absentImageName === undefined
      ? legacy.images.find((image) => image.digest === imp.imageDigest)
      : undefined;

  // an imp whose image the backup doesn't hold can have no name for it
  const named = saved?.name ?? absentImageName;

  const imageName =
    named === undefined || named === '' ? `image-${ports.buildDigestTag(imp.imageDigest)}` : named;

  const copy = ports.copies.parseLegacyCopy(fields, imageName);

  if (isRefused(copy)) {
    throw new BackupError(
      'BAD_REQUEST',
      `the backup's manifest is not valid: imp ${imp.name}: ${copy.message}`,
    );
  }

  if (absentImageName === undefined) {
    return copy.toJson();
  }

  const left = [...copy.left, ABSENT_IMAGE];

  return ports.copies.exportCopy(copy.definition, copy.parts, left).toJson();
}
