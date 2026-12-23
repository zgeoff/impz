import { rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseImpRef } from '@impz/api';
import type { BackupRestore, Imp, ImpRef } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { P, match } from 'ts-pattern';
import type { TokenStore } from '../../identity/auth/token-store';
import type { ImageService } from '../../imps/images/image-service';
import type { Imps } from '../../imps/imps/imp-service';
import type { NetworkService } from '../../network/networks/network-service';
import { readHostGuestArch } from '../../platform/arch/read-host-guest-arch';
import type { AddressedImp } from '../../platform/db/find-address-refusal';
import { listImps, readImpById } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase, OpenImpDatabase } from '../../platform/db/open-database';
import {
  buildNotBackedUpError,
  buildNotFoundError,
} from '../../platform/errors/build-not-found-error';
import { ImpdError } from '../../platform/errors/impd-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import { BACKUP_TREE } from '../../vm/storage/build-imp-paths';
import type { buildBackupPaths } from '../../vm/storage/build-imp-paths';
import type { DiskBudget } from '../../vm/storage/disk-budget';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import type { StorageGate } from '../../vm/storage/storage-gate';
import { writeChangedBlocks } from '../../vm/storage/write-changed-blocks';
import type { ImpGrants } from '../imp-grants';
import { createImageFromFile } from '../imp-import/create-image-from-file';
import { readImageInUse } from '../imp-import/read-image-in-use';
import { replayCheckpoints } from '../imp-import/replay-checkpoints';
import { resolveImportedImageName } from '../imp-import/resolve-imported-image-name';
import { resolveImportedPolicy } from '../imp-import/resolve-imported-policy';
import { restoreGrants } from '../imp-import/restore-grants';
import { BackupManifestSchema } from './backup-manifest';
import type { BackupManifest, ManifestImage, ManifestImp } from './backup-manifest';
import { createRestoredAccess } from './create-restored-access';
import { pickRestoreStep } from './pick-restore-step';
import type { ManifestExcluded, RestoreStep, SnapshotView } from './pick-restore-step';
import { requireRestorableName } from './require-restorable-name';
import type { Restic, ResticSnapshot } from './restic';

export interface RestoreInput {
  readonly name?: string | undefined;
  readonly all?: boolean | undefined;
  readonly at?: Date | undefined;
  readonly as?: string | undefined;
  readonly merge?: boolean | undefined;
}

export interface RestoreDeps {
  readonly db: ImpDatabase;
  readonly openDatabase: OpenImpDatabase;
  readonly imps: Pick<Imps, 'createImp' | 'destroyImp' | 'requireFreeName'>;
  readonly grants: Pick<ImpGrants, 'addGrant'>;
  readonly tokens: Pick<TokenStore, 'createRestored'>;
  readonly networks: Pick<NetworkService, 'writeMissingNetworks' | 'removeEmptyNetworks'>;
  readonly storage: Pick<StorageBackend, 'createImpDisk' | 'resolveImpPaths'>;
  readonly artifacts: Pick<ArtifactService, 'createArtifact' | 'holdArtifact'>;
  readonly images: Pick<ImageService, 'resolveImage'>;
  readonly restic: Pick<Restic, 'unlock' | 'listSnapshots' | 'dump' | 'restore'>;
  readonly paths: Pick<ReturnType<typeof buildBackupPaths>, 'tree' | 'restoreDir'>;
  readonly storageGate: Pick<StorageGate, 'join'>;
  readonly diskBudget: Pick<DiskBudget, 'withRoom'>;
  readonly now: () => Date;
}

type SkippedGrant = BackupRestore['skippedGrants'][number];

export async function runRestore(deps: RestoreDeps, input: RestoreInput): Promise<BackupRestore> {
  // read once: the restore awaits below, and a caller must not change what it decided on
  const requested = input.name;
  const all = input.all;

  if ((all === true) === (requested !== undefined)) {
    throw new ImpdError('BAD_REQUEST', { message: 'restore one imp by name, or all of them' });
  }

  if (all === true && input.as !== undefined) {
    throw new ImpdError('BAD_REQUEST', { message: '`as` renames one imp, not all of them' });
  }

  // an ID, a name or project/name; the snapshots are tagged by plain name
  const ref = requested === undefined ? null : parseImpRef(requested);

  // a name that is no reference must not read as a restore of every imp
  if (requested !== undefined && ref === null) {
    throw new ImpdError('BAD_REQUEST', { message: `${requested} is not an imp name or ID` });
  }

  // A stale lock from a crashed run would block even reading the repository.
  await deps.restic.unlock();

  const label = requested ?? 'any imp';
  const tagged = ref === null ? undefined : await readTaggedName(deps, ref);

  const found = await readPoint(deps, {
    at: input.at ?? deps.now(),
    ref,
    tagged,
    label,
  });

  const point = found.point;
  const manifest = found.manifest;
  const base = point.paths[0] ?? deps.paths.tree;

  const chosen = match(found.step)
    .with(null, () => manifest.imps)
    .with({ kind: 'restore' }, (step) => manifest.imps.filter((imp) => imp.id === step.id))
    .with({ kind: 'refuse' }, (step) => {
      throw buildLeftOutError(label, point, step.excluded);
    })
    .with({ kind: P.union('older', 'read-copy') }, (step) => {
      throw new Error(`a restore point never ends on the step ${step.kind}`);
    })
    .exhaustive();

  const notRestorable =
    found.step === null
      ? manifest.excluded.map((imp) => ({ imp: imp.name, reason: imp.reason }))
      : [];

  const present = await listImps(deps.db);

  if (all === true && present.length > 0 && input.merge !== true) {
    throw new ImpdError('PRECONDITION_FAILED', {
      message: `impd has ${String(present.length)} imps already; restore --all --merge adds the backup's imps to them`,
    });
  }

  // each entry counts the entries before it, so two that share a host label fail here, before
  // anything is written, and not at the second insert
  const claimed: AddressedImp[] = [...present];

  for (const imp of chosen) {
    const name = input.as ?? imp.name;

    deps.imps.requireFreeName(name, imp.project, imp.servicePorts);

    requireRestorableName(claimed, imp, name);

    claimed.push({ project: imp.project, name, servicePorts: imp.servicePorts });
  }

  const workDir = join(deps.paths.restoreDir, Bun.randomUUIDv7());
  const restored: Imp[] = [];
  const skippedGrants: SkippedGrant[] = [];

  try {
    const database =
      all === true && manifest.database !== null
        ? await createRestoredDatabase(deps, {
            point,
            base,
            database: manifest.database,
            workDir,
          })
        : undefined;

    const imageNames = new Map<string, string>();

    const templates = manifest.images.filter((image) => image.source === 'imp');

    const digests = new Set([
      ...chosen.flatMap((imp) => (imp.absentImageName === undefined ? [imp.imageDigest] : [])),
      ...(all === true ? templates.map((image) => image.digest) : []),
    ]);

    for (const digest of digests) {
      const image = manifest.images.find((candidate) => candidate.digest === digest);

      if (image === undefined) {
        throw new Error(`the backup holds no image ${digest}`);
      }

      const imageName = await createRestoredImage(deps, { point, base, image, workDir });

      imageNames.set(digest, imageName);
    }

    for (const imp of chosen) {
      const target = { name: input.as ?? imp.name, image: imageNames.get(imp.imageDigest) ?? '' };

      const created = await createRestoredImp(deps, { point, base, imp, target, workDir });

      restored.push(created);

      const skipped = await restoreGrants(
        deps,
        { kind: 'resolved', imp: { id: created.id, project: imp.project, name: target.name } },
        imp,
      );

      skippedGrants.push(
        ...skipped.map((grant) => ({
          imp: target.name,
          secret: grant.secret,
          reason: grant.reason,
        })),
      );

      getImpdLogger('backup')
        .with({ imp: target.name })
        .info('restored from {id} ({time})', { id: point.id, time: point.time.toISOString() });
    }

    return {
      imps: restored,
      skippedGrants,
      notRestorable,
      ...(database !== undefined && { database }),
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

// The plain name the snapshots of the imp that a reference names are tagged with; none for an ID of
// an imp that no longer exists, which the manifests of every snapshot are searched for.
async function readTaggedName(
  deps: RestoreDeps,
  ref: Readonly<ImpRef>,
): Promise<string | undefined> {
  if (ref.kind === 'name') {
    return ref.name;
  }

  const imp = await readImpById(deps.db, ref.id);

  return imp?.name;
}

interface PointQuery {
  readonly at: Date;
  readonly ref: Readonly<ImpRef> | null;

  // the plain name the snapshots of the imp are tagged with, or none to search every snapshot
  readonly tagged: string | undefined;
  readonly label: string;
}

interface FoundPoint {
  readonly point: ResticSnapshot;
  readonly manifest: BackupManifest;

  // what the point says about the imp a restore names; none for a restore of every imp
  readonly step: RestoreStep | null;
}

// The newest snapshot at or before `at` that holds the imp or refuses its restore, since a tag names
// a plain name that several projects can hold.
async function readPoint(deps: RestoreDeps, query: Readonly<PointQuery>): Promise<FoundPoint> {
  const points = await deps.restic.listSnapshots();

  const candidates = points
    .filter(
      (candidate) =>
        candidate.time.getTime() <= query.at.getTime() &&
        (query.tagged === undefined ||
          candidate.tags.includes(`imp=${query.tagged}`) ||
          candidate.tags.includes(`excluded=${query.tagged}`)),
    )
    .toReversed();

  for (const point of candidates) {
    const manifest = await readManifest(deps, point);

    if (query.ref === null) {
      return { point, manifest, step: null };
    }

    const step = await readRestoreStep(deps, { point, manifest, ref: query.ref });

    if (step.kind !== 'older') {
      return { point, manifest, step };
    }
  }

  throw buildNotFoundError('backup', `${query.label} at ${query.at.toISOString()}`);
}

async function readManifest(deps: RestoreDeps, point: ResticSnapshot): Promise<BackupManifest> {
  const base = point.paths[0] ?? deps.paths.tree;

  const manifestText = await deps.restic.dump(point.id, join(base, BACKUP_TREE.manifest));

  const manifest = BackupManifestSchema.safeParse(JSON.parse(manifestText));

  if (!manifest.success) {
    throw new ImpdError('BAD_REQUEST', {
      message: `the backup's manifest is not valid: ${manifest.error.issues
        .map((issue) => `${issue.path.join('.')} ${issue.message}`)
        .join('; ')}`,
    });
  }

  return manifest.data;
}

interface StepQuery {
  readonly point: ResticSnapshot;
  readonly manifest: BackupManifest;
  readonly ref: Readonly<ImpRef>;
}

// Reads the point's database copy only when the manifest alone can't settle the restore.
async function readRestoreStep(
  deps: RestoreDeps,
  query: Readonly<StepQuery>,
): Promise<RestoreStep> {
  const database = query.manifest.database;

  const view: SnapshotView = {
    ref: query.ref,
    imps: query.manifest.imps,
    excluded: query.manifest.excluded,
    copy: database === null ? 'none' : 'unread',
  };

  const step = pickRestoreStep(view);

  if (step.kind !== 'read-copy' || database === null) {
    return step;
  }

  return pickRestoreStep({ ...view, copy: await readCopiedImps(deps, query.point, database) });
}

async function readCopiedImps(
  deps: RestoreDeps,
  point: ResticSnapshot,
  database: NonNullable<BackupManifest['database']>,
): Promise<ImpRecord[]> {
  const workDir = join(deps.paths.restoreDir, Bun.randomUUIDv7());
  const base = point.paths[0] ?? deps.paths.tree;
  const file = requireTreeDatabase(database.file);

  try {
    return await deps.diskBudget.withRoom(database.sizeBytes, async () => {
      await deps.restic.restore(
        point.id,
        join(base, dirname(file)),
        join(workDir, dirname(file)),
        [],
      );

      const copy = await deps.openDatabase(join(workDir, file), () => deps.now().getTime());

      try {
        return await listImps(copy);
      } finally {
        await copy.destroy();
      }
    });
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

// An altered manifest could name another path, which would restore a file
// outside the restore's directory.
function requireTreeDatabase(database: string): string {
  if (database !== BACKUP_TREE.database) {
    throw new Error(
      `the backup names its database copy at ${database}, not ${BACKUP_TREE.database}`,
    );
  }

  return database;
}

function buildLeftOutError(
  label: string,
  point: ResticSnapshot,
  excluded: readonly ManifestExcluded[],
): ImpdError {
  const backup = `backup ${point.id} (${point.time.toISOString()})`;
  const unknown = excluded.find((imp) => imp.id === null);

  if (unknown === undefined) {
    return buildNotBackedUpError(label, `${backup} holds none of its files`);
  }

  return new ImpdError('PRECONDITION_FAILED', {
    message: `${backup} leaves out an imp named ${unknown.name} (${unknown.reason}) without recording its project, so it may be ${label}; restore it --at a time before that backup`,
  });
}

interface CreateRestoredDatabaseOptions {
  readonly point: ResticSnapshot;
  readonly base: string;
  readonly database: NonNullable<BackupManifest['database']>;
  readonly workDir: string;
}

async function createRestoredDatabase(deps: RestoreDeps, options: CreateRestoredDatabaseOptions) {
  const point = options.point;
  const base = options.base;
  const database = options.database;
  const workDir = options.workDir;
  const file = requireTreeDatabase(database.file);
  const directory = join(workDir, dirname(file));

  const access = await deps.diskBudget.withRoom(database.sizeBytes, async () => {
    await deps.restic.restore(point.id, join(base, dirname(file)), directory, []);

    return createRestoredAccess(deps.db, deps.tokens, deps.openDatabase, join(workDir, file));
  });

  getImpdLogger('backup').info('restored {tokens} tokens and {secrets} secrets from {id}', {
    tokens: String(access.tokens.length),
    secrets: String(access.secrets.length),
    id: point.id,
  });

  return access;
}

interface CreateRestoredImageOptions {
  readonly point: ResticSnapshot;
  readonly base: string;
  readonly image: ManifestImage;
  readonly workDir: string;
}

function createRestoredImage(
  deps: RestoreDeps,
  options: CreateRestoredImageOptions,
): Promise<string> {
  return deps.storageGate.join(() =>
    deps.diskBudget.withRoom(2 * options.image.sizeBytes, () => createJoinedImage(deps, options)),
  );
}

async function createJoinedImage(
  deps: RestoreDeps,
  options: CreateRestoredImageOptions,
): Promise<string> {
  const point = options.point;
  const base = options.base;
  const image = options.image;
  const workDir = options.workDir;

  const existing = await readImageInUse(deps.db, [image.digest], deps.now().getTime());

  if (existing !== undefined) {
    return existing.name;
  }

  // The name check goes before the download, so a taken name fails the restore early.
  await resolveImportedImageName(deps.db, image.name, image.digest);

  const directory = join(workDir, image.dir);

  await deps.restic.restore(point.id, join(base, image.dir), directory, []);

  try {
    return await createImageFromFile(
      { ...deps, now: () => deps.now().getTime() },
      {
        name: image.name,
        ref: image.ref,
        digest: image.digest,
        receivedDigest: null,
        source: image.source,
        sourceImp: image.sourceImp,
        arch: image.arch,
        rootfsPath: join(directory, 'rootfs.ext4'),
        configPath: join(directory, 'config.json'),
      },
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

interface RestoreTarget {
  readonly name: string;
  readonly image: string;
}

interface RestoredSizes {
  readonly diskBytes: number;
  readonly usedBytes?: number | undefined;
}

interface CreateRestoredImpOptions {
  readonly point: ResticSnapshot;
  readonly base: string;
  readonly imp: ManifestImp;
  readonly target: RestoreTarget;
  readonly workDir: string;
}

async function createRestoredImp(
  deps: RestoreDeps,
  options: CreateRestoredImpOptions,
): Promise<Imp> {
  const point = options.point;
  const base = options.base;
  const imp = options.imp;
  const target = options.target;
  const workDir = options.workDir;
  const created: { id: string | null } = { id: null };

  const writeRestoredFile = (file: string, disk: string, sizes: RestoredSizes) => {
    const bytes = sizes.usedBytes === undefined ? sizes.diskBytes : 2 * sizes.usedBytes;

    return deps.diskBudget.withRoom(bytes, async () => {
      const fileDir = dirname(file);

      await deps.restic.restore(point.id, join(base, fileDir), join(workDir, fileDir), []);

      try {
        await writeChangedBlocks(join(workDir, file), disk);
      } finally {
        rmSync(join(workDir, fileDir), { recursive: true, force: true });
      }
    });
  };

  const writeRestoredDisk = async (impId: string) => {
    created.id = impId;

    const disk = await replayCheckpoints(deps, {
      impId,
      checkpoints: imp.checkpoints,
      writeCheckpoint: (checkpoint, _index, replayed) =>
        writeRestoredFile(checkpoint.disk, replayed, checkpoint),
    });

    await writeRestoredFile(imp.disk, disk, imp);
  };

  const networks = await deps.networks.writeMissingNetworks(imp.networks);
  const idHolder = await readImpById(deps.db, imp.id);

  try {
    return await deps.imps.createImp({
      ...(idHolder === undefined && { id: imp.id }),
      ...(imp.clonedDigest !== undefined && { imageDigest: imp.clonedDigest }),
      name: target.name,
      networkIds: networks.ids,
      image:
        imp.absentImageName === undefined
          ? await deps.images.resolveImage(target.image)
          : {
              kind: 'absent',
              name: imp.absentImageName,
              digest: imp.clonedDigest ?? imp.imageDigest,
              arch: readHostGuestArch(),
            },
      vcpus: imp.vcpus,
      memoryMib: imp.memoryMib,
      maxMemoryMib: imp.maxMemoryMib ?? undefined,
      httpPort: imp.httpPort,
      policy: resolveImportedPolicy({
        mode: imp.egressPolicy,
        allow: imp.egressAllow,
        onUnknown: (mode) => {
          getImpdLogger('backup')
            .with({ imp: target.name })
            .warning('unknown egress policy {egressPolicy}; imported as none', {
              egressPolicy: JSON.stringify(mode),
            });
        },
      }),
      isIdentityResetPending: imp.identityResetPending,
      owner: imp.owner,
      project: imp.project,
      labels: imp.labels,
      servicePorts: imp.servicePorts,
      start: false,
      prepareDisk: writeRestoredDisk,
    });
  } catch (error) {
    await removeFailedImp(deps, target.name, created.id);

    await deps.networks.removeEmptyNetworks(networks.created);

    throw error;
  }
}

async function removeFailedImp(
  deps: RestoreDeps,
  name: string,
  impId: string | null,
): Promise<void> {
  const found = impId === null ? undefined : await readImpById(deps.db, impId);

  if (found === undefined) {
    return;
  }

  await deps.imps.destroyImp({ kind: 'resolved', imp: found }).catch((error: unknown) => {
    getImpdLogger('backup')
      .with({ imp: name })
      .warning('a failed restore left the imp: {error}', { error: getErrorMessage(error) });
  });
}
