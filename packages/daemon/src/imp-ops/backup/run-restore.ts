import { rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { formatImpRef, parseImpRef } from '@impz/api';
import type { BackupRestore, Imp, ImpRef } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { match } from 'ts-pattern';
import type { TokenStore } from '../../identity/auth/token-store';
import type { ImageService } from '../../imps/images/image-service';
import type { Imps } from '../../imps/imps/imp-service';
import type { NetworkService } from '../../network/networks/network-service';
import { listImps, readImpById } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import { openDatabase } from '../../platform/db/open-database';
import type { ImpDatabase } from '../../platform/db/open-database';
import {
  buildConflictError,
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
  if ((input.all === true) === (input.name !== undefined)) {
    throw new ImpdError('BAD_REQUEST', { message: 'restore one imp by name, or all of them' });
  }

  if (input.all === true && input.as !== undefined) {
    throw new ImpdError('BAD_REQUEST', { message: '`as` renames one imp, not all of them' });
  }

  // A stale lock from a crashed run would block even reading the repository.
  await deps.restic.unlock();

  // an ID, a name or project/name; the snapshots are tagged by plain name
  const ref = input.name === undefined ? null : parseImpRef(input.name);
  const tagged = ref === null ? undefined : await readTaggedName(deps, ref);

  const found = await readPoint(deps, {
    at: input.at ?? deps.now(),
    ref,
    tagged,
    label: input.name ?? 'any imp',
  });

  const point = found.point;
  const manifest = found.manifest;
  const base = point.paths[0] ?? deps.paths.tree;
  const chosen = manifest.imps.filter((imp) => input.all === true || isNamedBy(ref, imp));
  const notRestorable = found.excluded.map((imp) => ({ imp: imp.name, reason: imp.reason }));

  if (input.name !== undefined && chosen.length === 0 && found.excluded.length > 0) {
    throw buildLeftOutError(input.name, point, found.excluded);
  }

  const present = await listImps(deps.db);

  if (input.all === true && present.length > 0 && input.merge !== true) {
    throw new ImpdError('PRECONDITION_FAILED', {
      message: `impd has ${String(present.length)} imps already; restore --all --merge adds the backup's imps to them`,
    });
  }

  for (const imp of chosen) {
    const name = input.as ?? imp.name;

    deps.imps.requireFreeName(name);

    // a name is taken only in the project the imp is restored into
    if (present.some((held) => held.name === name && held.project === imp.project)) {
      const taken = formatImpRef({ project: imp.project, name });

      throw buildConflictError(
        'imp',
        taken,
        `an imp named ${taken} exists; restore it --as another name`,
      );
    }
  }

  const workDir = join(deps.paths.restoreDir, Bun.randomUUIDv7());
  const restored: Imp[] = [];
  const skippedGrants: SkippedGrant[] = [];

  try {
    const database =
      input.all === true && manifest.database !== null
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
      ...chosen.map((imp) => imp.imageDigest),
      ...(input.all === true ? templates.map((image) => image.digest) : []),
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

type ManifestExcluded = BackupManifest['excluded'][number];

interface FoundPoint {
  readonly point: ResticSnapshot;
  readonly manifest: BackupManifest;

  // the imps the snapshot leaves out that the restore may name
  readonly excluded: readonly ManifestExcluded[];
}

// The newest snapshot at or before `at` whose manifest holds the imp, since a tag names a plain name
// that several projects can hold.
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
      return { point, manifest, excluded: manifest.excluded };
    }

    if (manifest.imps.some((imp) => isNamedBy(query.ref, imp))) {
      return { point, manifest, excluded: [] };
    }

    const excluded = manifest.excluded.filter((imp) => isExcludedBy(query.ref, imp));

    const known = await readKnownExclusions(deps, { point, manifest, excluded });

    const named = known.filter((imp) => isExcludedBy(query.ref, imp));

    if (named.length > 0) {
      return { point, manifest, excluded: named };
    }
  }

  throw buildNotFoundError('backup', `${query.label} at ${query.at.toISOString()}`);
}

async function readManifest(deps: RestoreDeps, point: ResticSnapshot): Promise<BackupManifest> {
  const base = point.paths[0] ?? deps.paths.tree;

  const manifestText = await deps.restic.dump(point.id, join(base, BACKUP_TREE.manifest));

  return BackupManifestSchema.parse(JSON.parse(manifestText));
}

function isNamedBy(
  ref: Readonly<ImpRef> | null,
  imp: Readonly<Pick<ManifestImp, 'name' | 'project'> & { id: string | null }>,
): boolean {
  return match(ref)
    .with(null, () => false)
    .with({ kind: 'id' }, (byID) => imp.id === byID.id)
    .with({ kind: 'name' }, (byName) => imp.name === byName.name && imp.project === byName.project)
    .exhaustive();
}

// An older impd recorded an imp it left out by its name alone, with no ID or project, so that
// record may stand for an imp of the name in any project. An imp is left out from its creation on,
// so the ID of an imp that a backup holds never names one that a backup leaves out.
function isExcludedBy(ref: Readonly<ImpRef> | null, imp: Readonly<ManifestExcluded>): boolean {
  return imp.id === null ? ref?.kind === 'name' && imp.name === ref.name : isNamedBy(ref, imp);
}

// A snapshot that carries a copy of impd's database records there the ID and project of each imp
// it left out, which an exclusion by name alone lacks.
async function readKnownExclusions(
  deps: RestoreDeps,
  found: Readonly<FoundPoint>,
): Promise<readonly ManifestExcluded[]> {
  const database = found.manifest.database;

  if (database === null || found.excluded.every((imp) => imp.id !== null)) {
    return found.excluded;
  }

  const workDir = join(deps.paths.restoreDir, Bun.randomUUIDv7());
  const base = found.point.paths[0] ?? deps.paths.tree;
  const file = requireTreeDatabase(database.file);

  try {
    const copied = await deps.diskBudget.withRoom(database.sizeBytes, async () => {
      await deps.restic.restore(
        found.point.id,
        join(base, dirname(file)),
        join(workDir, dirname(file)),
        [],
      );

      return readCopiedImps(join(workDir, file));
    });

    return pickKnownExclusions(found.excluded, copied);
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

async function readCopiedImps(copyPath: string): Promise<ImpRecord[]> {
  const copy = await openDatabase(copyPath);

  try {
    return await listImps(copy);
  } finally {
    await copy.destroy();
  }
}

// Each exclusion by name alone becomes the left-out imps of that name in the database copy, and
// stays as it was when the copy has none, so the restore still refuses rather than go further back.
function pickKnownExclusions(
  excluded: readonly ManifestExcluded[],
  copied: readonly Pick<ImpRecord, 'id' | 'name' | 'project' | 'isBackedUp'>[],
): ManifestExcluded[] {
  const known = excluded.flatMap((imp) => {
    if (imp.id !== null) {
      return [imp];
    }

    const matches = copied.filter((copy) => !copy.isBackedUp && copy.name === imp.name);

    return matches.length === 0
      ? [imp]
      : matches.map((copy) => ({
          id: copy.id,
          project: copy.project,
          name: imp.name,
          reason: imp.reason,
        }));
  });

  return known.filter(
    (imp, index) => imp.id === null || known.findIndex((other) => other.id === imp.id) === index,
  );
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

    return createRestoredAccess(deps.db, deps.tokens, join(workDir, file));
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
      image: await deps.images.resolveImage(target.image),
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
