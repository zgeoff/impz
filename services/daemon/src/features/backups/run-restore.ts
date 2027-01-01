import { rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { formatImpRef, parseImpRef } from '@impz/api';
import type { BackupRestore, ImpRef } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { toSettledResult } from '@zgeoff/std';
import { P, match } from 'ts-pattern';
import { readHostGuestArch } from '../../platform/arch/read-host-guest-arch';
import type { AddressedImp } from '../../platform/db/find-address-refusal';
import { listImps, readImpById } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { buildNotFoundError } from '../../platform/errors/build-not-found-error';
import { ImpdError } from '../../platform/errors/impd-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { BACKUP_TREE } from '../../vm/storage/build-imp-paths';
import { NOT_BACKED_UP_REASON } from './constants';
import { createRestoredImp } from './create-restored-imp';
import { parseBackupManifest } from './parse-backup-manifest';
import { parseSavedParts } from './parse-saved-parts';
import { pickRestoreStep } from './pick-restore-step';
import type { RestoreStep, SnapshotView } from './pick-restore-step';
import { pickRestoreWork } from './pick-restore-work';
import type { FailedImp } from './pick-restore-work';
import { readRestoredImage } from './read-restored-image';
import { removeRestoreFiles } from './remove-restore-files';
import { requireRestorableName } from './require-restorable-name';
import type { ResticSnapshot } from './restic';
import { runHostPartsRestore } from './run-host-parts-restore';
import type {
  LeftOutImp,
  LoweredCpuLimit,
  RestorableImp,
  RestoreDeps,
  RestoreInput,
  RestoreManifest,
  RestoredImage,
  RestoredImp,
  RestoredImpDeps,
  SavedPart,
  SkippedGrant,
} from './types';

export async function runRestore(
  given: RestoreDeps,
  input: RestoreInput,
  signal?: AbortSignal,
): Promise<BackupRestore> {
  const deps: RestoreDeps = { ...given, restic: toCancellable(given.restic, signal) };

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
  const restored: RestoredImp[] = [];
  const skippedGrants: SkippedGrant[] = [];
  const loweredCpuLimits: LoweredCpuLimit[] = [];
  const wasPublic: string[] = [];
  const failed: FailedImp[] = [...work.failed];

  const readImage: RestoredImpDeps['readImage'] = (image) =>
    readRestoredImage(deps.db, image, deps.now().getTime());

  try {
    // read before the restore is open, because an open one stops impd from forgetting old backups
    const parts =
      all === true ? await readSavedParts(deps, { point, base, manifest, workDir }) : null;

    signal?.throwIfAborted();

    if (all === true) {
      deps.state.writeState({ openRestore: { id: point.id, at: input.at ?? null } });
    }

    const host = await runHostPartsRestore(deps.restic, {
      point,
      base,
      manifest,
      imps: work.missing,
      parts,
      signal,
    });

    failed.push(...host.failed);

    for (const imp of work.missing) {
      signal?.throwIfAborted();
      const name = input.as ?? imp.name;

      const createImp = async () => {
        const target = { name, image: await readTargetImage(readImage, imp) };

        return createRestoredImp({ ...deps, readImage }, { point, base, imp, target, workDir });
      };

      const created = await toSettledResult(createImp());

      if (created.status === 'rejected') {
        // a download that a cancel ended is no failure of the imp
        signal?.throwIfAborted();

        if (all !== true) {
          throw created.reason;
        }

        const reason = getErrorMessage(created.reason);

        failed.push({ imp: formatImpRef(imp), reason });

        getImpdLogger('backup').with({ imp: name }).warning('not restored: {reason}', { reason });
        continue;
      }

      restored.push(created.value.imp);
      skippedGrants.push(...created.value.skippedGrants);

      if (created.value.loweredCpuLimit !== null) {
        loweredCpuLimits.push(created.value.loweredCpuLimit);
      }

      const log = getImpdLogger('backup').with({ imp: name });

      for (const left of imp.copy.left) {
        // the answer has a list of its own for these
        if (left.what === 'exposure') {
          wasPublic.push(formatImpRef({ project: imp.project, name }));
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
      ...(host.access !== null && { database: host.access }),
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

// The restic of one restore: a cancel ends the download under way, and no other one starts.
function toCancellable(
  restic: RestoreDeps['restic'],
  signal: AbortSignal | undefined,
): RestoreDeps['restic'] {
  return {
    unlock: restic.unlock,
    listSnapshots: () =>
      Promise.try(() => {
        signal?.throwIfAborted();

        return restic.listSnapshots();
      }),
    dump: (snapshotID, path) =>
      Promise.try(() => {
        signal?.throwIfAborted();

        return restic.dump(snapshotID, path);
      }),
    restore: async (snapshotID, directory, folder) => {
      signal?.throwIfAborted();

      await restic.restore(snapshotID, directory, folder, signal);
    },
  };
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

  return parseBackupManifest(JSON.parse(manifestText), deps.hostParts);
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
    return await withLegacyDatabase(deps, { point, base, database, workDir }, listImps);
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
// The open brings the copy to the tables of this impd.
function withLegacyDatabase<T>(
  deps: RestoreDeps,
  options: LegacyDatabaseOptions,
  work: (copy: ImpDatabase) => Promise<T>,
): Promise<T> {
  const file = options.database.path;
  const directory = join(options.workDir, dirname(file));

  return deps.diskBudget.withRoom(options.database.sizeBytes, async () => {
    await deps.restic.restore(options.point.id, join(options.base, dirname(file)), directory);

    const copy = await deps.openDatabase(join(options.workDir, file), () => deps.now().getTime());

    try {
      return await work(copy);
    } finally {
      await copy.destroy();
    }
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
    return new ImpdError('PRECONDITION_FAILED', {
      message: `imp ${label} is left out of backups (${NOT_BACKED_UP_REASON}): ${backup} holds none of its files`,
    });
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

interface SavedPartsOptions {
  readonly point: ResticSnapshot;
  readonly base: string;
  readonly manifest: RestoreManifest;
  readonly workDir: string;
}

// What the parts without files saved. A backup of version 1 has them only in its copy of the
// database.
async function readSavedParts(
  deps: RestoreDeps,
  options: SavedPartsOptions,
): Promise<readonly SavedPart[]> {
  const database = options.manifest.legacyDatabase;

  const values =
    database === null
      ? options.manifest.partValues
      : await withLegacyDatabase(deps, { ...options, database }, deps.readCopiedParts);

  return parseSavedParts(deps.hostParts.others, values);
}

async function readTargetImage(
  readImage: RestoredImpDeps['readImage'],
  imp: RestorableImp,
): Promise<RestoredImage> {
  const saved = imp.image.kind === 'saved' ? imp.image.image : undefined;
  const here = saved === undefined ? undefined : await readImage(saved);

  return {
    saved: here === undefined ? undefined : saved,
    name: here?.name ?? imp.copy.definition.imageName,
    arch: saved?.arch ?? readHostGuestArch(),
  };
}
