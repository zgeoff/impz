import { existsSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import * as z from 'zod';
import { SnapshotMetaSchema } from '../../core/life/saved-memory/snapshot-meta';
import { listImps } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { readRegularFile } from '../../vm/files/write-regular-file';
import type { ImpPaths } from '../../vm/storage/build-imp-paths';
import { buildLegacySleepKey } from '../../vm/storage/build-legacy-sleep-key';
import { LEGACY_SLEEP_FILES } from '../../vm/storage/constants';
import type { StorageBackend } from '../../vm/storage/storage-backend';

interface ImportDeps {
  readonly db: ImpDatabase;
  readonly storage: Pick<StorageBackend, 'resolveImpPaths'>;
}

// Makes the sleep memory that an older impd left in an imp's snapshot folder a `sleep` artifact in
// place, with no copy. A folder with no whole `meta.json`, or of an imp that is neither asleep nor
// receiving a move, holds memory that no wake may load, so its files go.
export async function importSleepSnapshots(deps: Readonly<ImportDeps>): Promise<void> {
  const logger = getImpdLogger('storage');

  for (const imp of await listImps(deps.db)) {
    const paths = deps.storage.resolveImpPaths(imp.id);

    if (!existsSync(paths.snapshotDir)) {
      continue;
    }

    const key = buildLegacySleepKey(imp.id);

    const imported = await deps.db
      .selectFrom('artifacts')
      .select('id')
      .where('storage_key', '=', key)
      .executeTakeFirst();

    // the row vouches for the files, so the old marker must not outlive it
    if (imported !== undefined) {
      rmSync(paths.snapshotMeta, { force: true });
      continue;
    }

    // a received memory that its sender has not committed yet lies in the same folder, on an imp
    // that is still stopped
    const hasMemory = imp.state === 'sleeping' || imp.moveState === 'receiving';
    const meta = hasMemory ? readWholeMeta(paths) : null;

    if (meta === null) {
      for (const name of LEGACY_SLEEP_FILES) {
        rmSync(join(paths.snapshotDir, name), { force: true });
      }

      continue;
    }

    await writeLegacySleep(deps.db, imp.id, paths, meta);

    rmSync(paths.snapshotMeta, { force: true });

    logger.info('imported the sleep memory of imp {impId} where it lies', { impId: imp.id });
  }
}

interface WholeMeta {
  readonly createdAt: number;
  readonly json: string;
}

function readWholeMeta(paths: Readonly<ImpPaths>): WholeMeta | null {
  if (!existsSync(paths.vmstate) || !existsSync(paths.memFile)) {
    return null;
  }

  try {
    const raw = z.json().parse(JSON.parse(readRegularFile(paths.snapshotMeta)));
    const parsed = SnapshotMetaSchema.parse(raw);

    return { createdAt: parsed.createdAt, json: JSON.stringify(raw) };
  } catch {
    return null;
  }
}

async function writeLegacySleep(
  db: ImpDatabase,
  impId: string,
  paths: Readonly<ImpPaths>,
  meta: Readonly<WholeMeta>,
): Promise<void> {
  const id = `sl-${Bun.randomUUIDv7('hex', meta.createdAt)}`;
  const sizeBytes = statSync(paths.vmstate).blocks * 512 + statSync(paths.memFile).blocks * 512;

  await withImpTransaction(db, async (trx) => {
    await trx
      .insertInto('artifacts')
      .values({
        id,
        kind: 'sleep',
        origin_imp_id: impId,
        parent_id: null,
        storage_key: buildLegacySleepKey(impId),
        digest: null,
        seal_error: null,
        source_digest: null,
        state: 'ready',
        parts: JSON.stringify(['vmstate', 'mem']),
        meta: meta.json,
        size_bytes: sizeBytes,
        created_at: meta.createdAt,
        last_used_at: meta.createdAt,
        seal_deferred: 1,
      })
      .execute();

    await trx
      .insertInto('artifact_tags')
      .values({
        scope: `imp:${impId}`,
        name: 'sleep',
        artifact_id: id,
        alias_of: null,
        ref: null,
        created_at: null,
      })
      .execute();
  });
}
