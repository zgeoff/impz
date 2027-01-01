import { basename } from 'node:path';
import * as z from 'zod';
import { readSavedFileMemoryNotes } from '../../core/files/read-saved-file-memory-notes';
import { readOpenWakes } from '../../core/life/match/read-open-wakes';
import { SnapshotMetaSchema } from '../../core/life/saved-memory/snapshot-meta';
import { listImps } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readVmIdentity } from '../../vm/sleep/vm-identity';
import { buildSystemDrivePath } from '../../vm/storage/build-imp-paths';
import type { ImpPaths } from '../../vm/storage/build-imp-paths';
import { removeUnusedSystemDrives } from '../../vm/storage/remove-unused-system-drives';

interface RemoveUnusedDrivesOptions {
  readonly dataDir: string;
  readonly findPaths: (impId: string) => ImpPaths;
  readonly currentDrivePath: string;
  readonly templateDrivePaths?: readonly string[];
}

export async function removeUnusedDrives(
  db: ImpDatabase,
  options: RemoveUnusedDrivesOptions,
): Promise<string[]> {
  const keep = await listDrivesInUse(db, options.findPaths);

  keep.add(basename(options.currentDrivePath));

  for (const notes of await readSavedFileMemoryNotes(db)) {
    const digest = notes.systemDrive.replace(/^sha256:/v, '');

    keep.add(basename(buildSystemDrivePath(options.dataDir, digest)));
  }

  // A boot template reopens its drive on every restore.
  for (const path of options.templateDrivePaths ?? []) {
    keep.add(basename(path));
  }

  return removeUnusedSystemDrives(options.dataDir, keep);
}

async function listDrivesInUse(
  db: ImpDatabase,
  findPaths: (impId: string) => ImpPaths,
): Promise<Set<string>> {
  const drives = new Set<string>();

  // the drive that an open wake's memory reopens, as the marker of an older impd's wake kept it
  for (const wake of await readOpenWakes(db)) {
    for (const file of wake.readOnlyFiles) {
      drives.add(basename(file));
    }
  }

  // every sleep artifact in use: the memory that an imp sleeps on, and the memory that its guest
  // woke from, which the next sleep builds on. A sleep with no hold waits for retention to remove it.
  const sleeps = await db
    .selectFrom('artifacts')
    .select('meta')
    .where('kind', '=', 'sleep')
    .where('state', '=', 'ready')
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom('file_holds')
          .select('file_holds.artifact_id')
          .whereRef('file_holds.artifact_id', '=', 'artifacts.id'),
      ),
    )
    .execute();

  for (const sleep of sleeps) {
    const raw = sleep.meta === null ? null : z.json().parse(JSON.parse(sleep.meta));
    const meta = SnapshotMetaSchema.safeParse(raw);

    if (meta.success && meta.data.systemDrivePath !== undefined) {
      drives.add(basename(meta.data.systemDrivePath));
    }
  }

  for (const imp of await listImps(db)) {
    const paths = findPaths(imp.id);
    const vm = imp.vmId === null ? null : readVmIdentity(paths);

    if (vm !== null) {
      drives.add(basename(vm.systemDrivePath));
    }
  }

  return drives;
}
