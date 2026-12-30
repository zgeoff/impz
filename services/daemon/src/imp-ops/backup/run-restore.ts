import { rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { formatImpRef, parseImpRef } from '@impz/api';
import type { BackupRestore, Imp, ImpRef } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { toSettledResult } from '@zgeoff/std';
import { P, match } from 'ts-pattern';
import { BackupManifestSchema } from '../../features/backups/backup-manifest';
import type { BackupManifest } from '../../features/backups/backup-manifest';
import { createRestoredAccess } from '../../features/backups/create-restored-access';
import type { RestoredAccess } from '../../features/backups/create-restored-access';
import { createRestoredImages } from '../../features/backups/create-restored-images';
import type { RestoredImagesDeps } from '../../features/backups/create-restored-images';
import { createRestoredImp } from '../../features/backups/create-restored-imp';
import { pickRestoreStep } from '../../features/backups/pick-restore-step';
import type {
  ManifestExcluded,
  RestoreStep,
  SnapshotView,
} from '../../features/backups/pick-restore-step';
import { pickRestoreWork } from '../../features/backups/pick-restore-work';
import type { FailedImp } from '../../features/backups/pick-restore-work';
import { pickRestoredImage } from '../../features/backups/pick-restored-image';
import { removeRestoreFiles } from '../../features/backups/remove-restore-files';
import { requireRestorableName } from '../../features/backups/require-restorable-name';
import type { ResticSnapshot } from '../../features/backups/restic';
import type { LoweredCpuLimit, SkippedGrant } from '../../features/backups/types';
import { readHostGuestArch } from '../../platform/arch/read-host-guest-arch';
import type { AddressedImp } from '../../platform/db/find-address-refusal';
import { listImps, readImpById } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import { pickCopyExposure } from '../../platform/db/pick-copy-exposure';
import {
  buildNotBackedUpError,
  buildNotFoundError,
} from '../../platform/errors/build-not-found-error';
import { ImpdError } from '../../platform/errors/impd-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { BACKUP_TREE } from '../../vm/storage/build-imp-paths';
import { createImageFromFile } from '../imp-import/create-image-from-file';
import { readImageInUse } from '../imp-import/read-image-in-use';
import { resolveImportedImageName } from '../imp-import/resolve-imported-image-name';
import type { RestoreDeps } from './types';

export interface RestoreInput {
  readonly name?: string | undefined;
  readonly all?: boolean | undefined;
  readonly at?: Date | undefined;
  readonly as?: string | undefined;
  readonly merge?: boolean | undefined;
}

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

  const state = deps.state.readState();

  // A stale lock from a crashed run would block even reading the repository.
  await deps.restic.unlock();

  const label = requested ?? 'any imp';
  const tagged = ref === null ? undefined : await readTaggedName(deps, ref);

  // A backup that ran since the restore was cut off holds only the imps that came back, so the same
  // restore goes on with the backup it began with, whatever backup its time picks by now.
  const open = all === true ? state.openRestore : null;
  const isRerun = open !== null && (input.at?.getTime() ?? null) === (open.at?.getTime() ?? null);

  const found = await readPoint(deps, {
    at: input.at ?? deps.now(),
    pointID: isRerun ? open.id : null,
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

  removeRestoreFiles(deps.dataDir);

  const present = await listImps(deps.db);

  if (all === true && present.length > 0 && input.merge !== true && open?.id !== point.id) {
    throw new ImpdError('PRECONDITION_FAILED', {
      message: `impd has ${String(present.length)} imps already; restore --all --merge leaves them as they are and adds the backup's other imps`,
    });
  }

  const work =
    all === true ? pickRestoreWork(chosen, present) : { missing: chosen, skipped: [], failed: [] };

  // each entry counts the entries before it, so two that share a host label fail here, before
  // anything is written, and not at the second insert
  const claimed: AddressedImp[] = [...present];

  for (const imp of work.missing) {
    const name = input.as ?? imp.name;

    deps.imps.requireFreeName(name, imp.project, imp.servicePorts);

    requireRestorableName(claimed, imp, name);

    claimed.push({ project: imp.project, name, servicePorts: imp.servicePorts });
  }

  const workDir = join(deps.paths.restoreDir, Bun.randomUUIDv7());
  const restored: Imp[] = [];
  const skippedGrants: SkippedGrant[] = [];
  const loweredCpuLimits: LoweredCpuLimit[] = [];
  const wasPublic: string[] = [];
  const failed: FailedImp[] = [...work.failed];
  const readImage = (digest: string) => readImageInUse(deps.db, [digest], deps.now().getTime());

  if (all === true) {
    deps.state.writeState({ openRestore: { id: point.id, at: input.at ?? null } });
  }

  try {
    const database =
      all === true
        ? await createRestoredDatabase(deps, {
            point,
            base,
            database: manifest.database,
            workDir,
          })
        : undefined;

    const images = await createRestoredImages(buildImageCalls(deps), {
      point,
      base,
      workDir,
      images: manifest.images,
      imps: work.missing,
      isEveryImage: all === true,
    });

    failed.push(...images.failed);

    for (const imp of work.missing) {
      const target = {
        name: input.as ?? imp.name,
        image: pickRestoredImage(imp, {
          images: manifest.images,
          names: images.names,
          hostArch: readHostGuestArch(),
        }),
      };

      const created = await toSettledResult(
        createRestoredImp({ ...deps, readImage }, { point, base, imp, target, workDir }),
      );

      if (created.status === 'rejected') {
        if (all !== true) {
          throw created.reason;
        }

        const reason = getErrorMessage(created.reason);

        failed.push({ imp: formatImpRef(imp), reason });

        getImpdLogger('backup')
          .with({ imp: target.name })
          .warning('not restored: {reason}', { reason });

        continue;
      }

      restored.push(created.value.imp);
      skippedGrants.push(...created.value.skippedGrants);

      if (created.value.loweredCpuLimit !== null) {
        loweredCpuLimits.push(created.value.loweredCpuLimit);
      }

      if (pickCopyExposure('kept', imp.isPublic).kind === 'drop') {
        wasPublic.push(formatImpRef({ project: imp.project, name: target.name }));
      }

      getImpdLogger('backup')
        .with({ imp: target.name })
        .info('restored from {id} ({time})', { id: point.id, time: point.time.toISOString() });
    }

    if (all === true && failed.length === 0) {
      deps.state.writeState({ openRestore: null });
    }

    return {
      imps: restored,
      skippedGrants,
      notRestorable,
      loweredCpuLimits,
      wasPublic,
      ...(all === true && {
        skipped: work.skipped,
        backup: { id: point.id, time: point.time },
      }),
      ...((all === true || failed.length > 0) && { failed }),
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

  // the one backup to read whatever `at` says, or null to pick by time
  readonly pointID: string | null;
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

  if (query.pointID !== null && !points.some((point) => point.id === query.pointID)) {
    throw new ImpdError('PRECONDITION_FAILED', {
      message: `the repository no longer holds backup ${query.pointID}, which an unfinished restore of every imp was reading; choose another with --at, and add --merge to keep the imps that are here`,
    });
  }

  const candidates = points
    .filter(
      (candidate) =>
        (query.pointID === null
          ? candidate.time.getTime() <= query.at.getTime()
          : candidate.id === query.pointID) &&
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
  readonly database: BackupManifest['database'];
  readonly workDir: string;
}

async function createRestoredDatabase(
  deps: RestoreDeps,
  options: CreateRestoredDatabaseOptions,
): Promise<RestoredAccess> {
  const point = options.point;
  const base = options.base;
  const database = options.database;
  const workDir = options.workDir;

  if (database === null) {
    return {
      tokens: [],
      secrets: [],
      skipped: [
        {
          name: 'tokens and secrets',
          reason:
            'the backup has no copy of the database, which is where they are; make each one again',
        },
      ],
    };
  }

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

function buildImageCalls(deps: RestoreDeps): RestoredImagesDeps {
  const now = () => deps.now().getTime();

  return {
    restic: deps.restic,
    withRoom: deps.diskBudget.withRoom,
    readName: async (digest) => {
      const image = await readImageInUse(deps.db, [digest], now());

      return image?.name;
    },
    requireFreeName: (image) => resolveImportedImageName(deps.db, image.name, image.digest),
    createImage: (image, directory) =>
      createImageFromFile(
        { db: deps.db, artifacts: deps.artifacts, now },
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
      ),
  };
}
