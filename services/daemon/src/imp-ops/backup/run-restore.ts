import { rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { formatImpRef, parseImpRef } from '@impz/api';
import type { BackupRestore, Imp, ImpRef } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { toSettledResult } from '@zgeoff/std';
import { P, match } from 'ts-pattern';
import { createRestoredAccess } from '../../features/backups/create-restored-access';
import type { RestoredAccess } from '../../features/backups/create-restored-access';
import { createRestoredImages } from '../../features/backups/create-restored-images';
import type { RestoredImagesDeps } from '../../features/backups/create-restored-images';
import { createRestoredImp } from '../../features/backups/create-restored-imp';
import { parseAccessParts } from '../../features/backups/parse-access-parts';
import type { SavedAccess } from '../../features/backups/parse-access-parts';
import { parseBackupManifest } from '../../features/backups/parse-backup-manifest';
import type { RestoreManifest } from '../../features/backups/parse-backup-manifest';
import { pickRestoreStep } from '../../features/backups/pick-restore-step';
import type { RestoreStep, SnapshotView } from '../../features/backups/pick-restore-step';
import { pickRestoreWork } from '../../features/backups/pick-restore-work';
import type { FailedImp } from '../../features/backups/pick-restore-work';
import { pickRestoredImage } from '../../features/backups/pick-restored-image';
import type { AccessParts } from '../../features/backups/read-access-parts';
import { readCopiedAccess } from '../../features/backups/read-copied-access';
import { removeRestoreFiles } from '../../features/backups/remove-restore-files';
import { requireRestorableName } from '../../features/backups/require-restorable-name';
import type { ResticSnapshot } from '../../features/backups/restic';
import type { LeftOutImp, LoweredCpuLimit, SkippedGrant } from '../../features/backups/types';
import { readHostGuestArch } from '../../platform/arch/read-host-guest-arch';
import type { AddressedImp } from '../../platform/db/find-address-refusal';
import { listImps, readImpById } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import { exposureCopyPart } from '../../platform/db/pick-copy-exposure';
import {
  NOT_BACKED_UP_REASON,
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

  const notRestorable = found.step === null ? collectNotRestorable(manifest) : [];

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

  try {
    // read before the restore is open, because an open one stops impd from forgetting old backups
    const access =
      all === true ? await readSavedAccess(deps, { point, base, manifest, workDir }) : null;

    if (all === true) {
      deps.state.writeState({ openRestore: { id: point.id, at: input.at ?? null } });
    }

    const database = all === true ? await runAccessRestore(deps, point, access) : undefined;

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

      const log = getImpdLogger('backup').with({ imp: target.name });

      for (const left of imp.copy.left) {
        if (left.what === exposureCopyPart.name) {
          wasPublic.push(formatImpRef({ project: imp.project, name: target.name }));
        } else {
          log.warning('came back without its {what}: {why}', { what: left.what, why: left.why });
        }
      }

      log.info('restored from {id} ({time})', { id: point.id, time: point.time.toISOString() });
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
  readonly manifest: RestoreManifest;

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

async function readManifest(deps: RestoreDeps, point: ResticSnapshot): Promise<RestoreManifest> {
  const base = point.paths[0] ?? deps.paths.tree;

  const manifestText = await deps.restic.dump(point.id, join(base, BACKUP_TREE.manifest));

  return parseBackupManifest(JSON.parse(manifestText));
}

interface StepQuery {
  readonly point: ResticSnapshot;
  readonly manifest: RestoreManifest;
  readonly ref: Readonly<ImpRef>;
}

// Reads the point's database copy only when the manifest alone can't settle the restore.
async function readRestoreStep(
  deps: RestoreDeps,
  query: Readonly<StepQuery>,
): Promise<RestoreStep> {
  const database = query.manifest.legacyDatabase;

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

type LegacyDatabase = NonNullable<RestoreManifest['legacyDatabase']>;

async function readCopiedImps(
  deps: RestoreDeps,
  point: ResticSnapshot,
  database: LegacyDatabase,
): Promise<ImpRecord[]> {
  const workDir = join(deps.paths.restoreDir, Bun.randomUUIDv7());
  const base = point.paths[0] ?? deps.paths.tree;

  try {
    return await withLegacyDatabase(deps, { point, base, database, workDir }, async (path) => {
      const copy = await deps.openDatabase(path, () => deps.now().getTime());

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

interface LegacyDatabaseOptions {
  readonly point: ResticSnapshot;
  readonly base: string;
  readonly database: LegacyDatabase;
  readonly workDir: string;
}

// Downloads the copy of the database of a version 1 backup, and keeps its room while work reads it.
function withLegacyDatabase<T>(
  deps: RestoreDeps,
  options: LegacyDatabaseOptions,
  work: (path: string) => Promise<T>,
): Promise<T> {
  const file = options.database.path;
  const directory = join(options.workDir, dirname(file));

  return deps.diskBudget.withRoom(options.database.sizeBytes, async () => {
    await deps.restic.restore(options.point.id, join(options.base, dirname(file)), directory, []);

    return work(join(options.workDir, file));
  });
}

function buildLeftOutError(
  label: string,
  point: ResticSnapshot,
  excluded: readonly LeftOutImp[],
): ImpdError {
  const backup = `backup ${point.id} (${point.time.toISOString()})`;
  const unknown = excluded.find((imp) => imp.id === null);

  if (unknown === undefined) {
    return buildNotBackedUpError(label, `${backup} holds none of its files`);
  }

  return new ImpdError('PRECONDITION_FAILED', {
    message: `${backup} leaves out an imp named ${unknown.name} (${NOT_BACKED_UP_REASON}) without recording its project, so it may be ${label}; restore it --at a time before that backup`,
  });
}

// The imps that the backup names and has no files of
function collectNotRestorable(
  manifest: RestoreManifest,
): NonNullable<BackupRestore['notRestorable']>[number][] {
  return [
    ...manifest.excluded.map((imp) => ({ imp: formatImpRef(imp), reason: NOT_BACKED_UP_REASON })),
    ...manifest.skipped.map((imp) => ({
      imp: formatImpRef(imp),
      reason: `the run skipped it (${imp.why}); restore it by name to use an older backup that has it`,
    })),
  ];
}

interface AccessRestoreOptions {
  readonly point: ResticSnapshot;
  readonly base: string;
  readonly manifest: RestoreManifest;
  readonly workDir: string;
}

// null when the backup holds none
async function readSavedAccess(
  deps: RestoreDeps,
  options: AccessRestoreOptions,
): Promise<SavedAccess | null> {
  const legacy = await readLegacyAccess(deps, options);

  const parts = options.manifest.access ?? legacy;

  return parts === null ? null : parseAccessParts(parts);
}

function readLegacyAccess(
  deps: RestoreDeps,
  options: AccessRestoreOptions,
): Promise<AccessParts | null> {
  const database = options.manifest.legacyDatabase;

  if (database === null) {
    return Promise.resolve(null);
  }

  return withLegacyDatabase(deps, { ...options, database }, (path) =>
    readCopiedAccess(deps.openDatabase, path, deps.db.log.now),
  );
}

async function runAccessRestore(
  deps: RestoreDeps,
  point: ResticSnapshot,
  saved: SavedAccess | null,
): Promise<RestoredAccess> {
  if (saved === null) {
    return {
      tokens: [],
      secrets: [],
      skipped: [
        {
          name: 'tokens and secrets',
          reason:
            'the backup holds none, because its host had IMP_BACKUP_DATABASE off; make each one again',
        },
      ],
    };
  }

  const access = await createRestoredAccess(deps.db, deps.tokens, saved);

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
