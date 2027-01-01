import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import invariant from 'tiny-invariant';
import { parseCopy } from '../../core/definition/parse-copy';
import { isRefused } from '../../core/tables/refused';
import type { Definition } from '../../core/write-imp/imp';
import { BackupManifestSchema } from '../../features/backups/backup-manifest';
import type { BackupManifest } from '../../features/backups/backup-manifest';
import { ABSENT_IMAGE, NOT_BACKED_UP_REASON } from '../../features/backups/constants';
import { LegacyManifestSchema } from '../../features/backups/legacy-manifest';
import type { LegacyManifest } from '../../features/backups/legacy-manifest';
import { exposureCopyPart } from '../../features/public-exposure/exposure-copy-part';
import { SavedImagesSchema } from '../../services/images/saved-images-schema';
import { BACKUP_TREE } from '../../vm/storage/build-imp-paths';

// Rewrites the manifest of a stored snapshot as version 1, whose files sit at the same paths. The
// edit makes it one that a certain older release wrote.
export function writeLegacySnapshot(
  directory: string,
  edit: (manifest: LegacyManifest) => unknown = (manifest) => manifest,
): void {
  const path = join(directory, BACKUP_TREE.manifest);
  const stored = readFileSync(path, 'utf8');
  const manifest = toLegacyManifest(BackupManifestSchema.parse(JSON.parse(stored)));

  writeFileSync(path, JSON.stringify(edit(manifest)));
}

function toLegacyManifest(manifest: BackupManifest): LegacyManifest {
  const part = manifest.hostParts['images'];

  invariant(part);

  const images = SavedImagesSchema.parse(part.value);

  return LegacyManifestSchema.parse({
    version: 1,
    runId: 'run',
    createdAt: new Date(0),
    imps: manifest.imps.map((imp) => toLegacyImp(imp, images)),
    excluded: manifest.excluded.map((imp) => ({
      id: imp.id,
      project: imp.project,
      name: imp.name,
      reason: NOT_BACKED_UP_REASON,
    })),
    images: images.map((image) => {
      const { filesID, ...fields } = image;
      const disk = part.files.find((file) => file.id === filesID);

      invariant(disk);

      return Object.assign(fields, { dir: dirname(disk.path) });
    }),
    database:
      manifest.database === null
        ? null
        : { file: manifest.database.path, sizeBytes: manifest.database.sizeBytes },
  });
}

function toLegacyImp(
  imp: BackupManifest['imps'][number],
  images: readonly { readonly name: string; readonly digest: string }[],
) {
  const copy = parseCopy('kept', { json: imp.copy });

  invariant(!isRefused(copy));

  const definition = copy.definition;
  const policy = copy.parts['network-policy'];
  const checkpoints = copy.parts.checkpoints;

  invariant(policy && checkpoints);

  const isAbsent = copy.left.some((left) => left.what === ABSENT_IMAGE.what);

  return {
    ...toCopyFields(definition),
    ...copy.parts.grants,
    egressPolicy: policy.mode,
    egressAllow: policy.allow,
    networks: policy.networks,
    identityResetPending: definition.needsNewIdentity,
    cpuLimit: definition.cpuLimit,
    cpuWeight: definition.cpuWeight,
    isPublic: copy.left.some((left) => left.what === exposureCopyPart.name),
    id: imp.id,
    imageDigest: images.find((image) => image.name === definition.imageName)?.digest ?? '',
    absentImageName: isAbsent ? definition.imageName : undefined,
    state: imp.state,
    synced: imp.isSynced,
    dir: BACKUP_TREE.buildImpDir(imp.id),
    grantsScoped: true,
    disk: imp.disk.path,
    usedBytes: imp.disk.usedBytes,
    checkpoints: imp.files.map((file, index) => ({
      id: file.id,
      label: checkpoints.list[index]?.label ?? null,
      createdAt: new Date(file.createdAtMs),
      disk: file.path,
      identity:
        file.origin === null ? undefined : { origin: file.origin, wasPending: file.wasPending },
      diskBytes: file.diskBytes,
      usedBytes: file.usedBytes,
    })),
  };
}

function toCopyFields(definition: Definition) {
  const {
    imageName,
    imageDigest,
    cpuLimit,
    cpuWeight,
    isBackedUp,
    needsNewIdentity,
    needsDiskGrow,
    coldBoots,
    ...fields
  } = definition;

  return { ...fields, clonedDigest: imageDigest };
}
