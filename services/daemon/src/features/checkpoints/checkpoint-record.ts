import type { CheckpointDetail, KeptCheckpoint } from '@impz/api';
import * as z from 'zod';
import { toApiCheckpoint } from '../../api/to-api-checkpoint';
import { appendImpEvent } from '../../platform/db/append-imp-event';
import { CheckpointIdentitySchema } from '../../platform/db/checkpoint-identity-schema';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpQueries } from '../../platform/db/open-database';
import { IMP_HOLDER_PREFIX, PIN_HOLDER_PREFIX } from './constants';

export interface CheckpointRecord {
  readonly id: string;
  readonly identity?: z.infer<typeof CheckpointIdentitySchema>;
  readonly impId: string;
  readonly label: string | null;
  readonly createdAt: Date;
  readonly sizeBytes: number | null;
  readonly diskBytes: number;

  // the name the artifact's files go by on the backend
  readonly storageKey: string;
}

const DEFAULT_DISK_BYTES = 34_359_738_368;

const CheckpointMetaSchema = z.object({
  diskBytes: z.number().optional(),
  identity: CheckpointIdentitySchema,
});

/* @internal */
export function parseCheckpointMeta(json: string | null) {
  const raw: unknown = json === null ? {} : JSON.parse(json);
  const meta = CheckpointMetaSchema.parse(raw);

  return {
    diskBytes: meta.diskBytes ?? DEFAULT_DISK_BYTES,
    ...(meta.identity !== undefined && { identity: meta.identity }),
  };
}

const FILE_COLUMNS = [
  'artifacts.id',
  'artifacts.origin_imp_id',
  'artifacts.storage_key',
  'artifacts.meta',
  'artifacts.size_bytes',
  'artifacts.created_at',
] as const;

// The hold makes the checkpoint: its files can outlive it, because a pin or a fork holds them too.
function selectCheckpoints(db: ImpQueries) {
  return db
    .selectFrom('artifacts')
    .innerJoin('file_holds', 'file_holds.artifact_id', 'artifacts.id')
    .select([...FILE_COLUMNS, 'file_holds.label'])
    .where('artifacts.kind', '=', 'checkpoint')
    .where('artifacts.state', '=', 'ready')
    .where((eb) => {
      const origin = eb.ref('artifacts.origin_imp_id');

      return eb('file_holds.holder', '=', eb(eb.val(IMP_HOLDER_PREFIX), '||', origin));
    });
}

interface CheckpointRow {
  readonly id: string;
  readonly origin_imp_id: string | null;
  readonly storage_key: string;
  readonly meta: string | null;
  readonly size_bytes: number;
  readonly created_at: number;
  readonly label: string | null;
}

function toCheckpointRecord(row: Readonly<CheckpointRow>): CheckpointRecord {
  return {
    id: row.id,
    impId: row.origin_imp_id ?? '',
    label: row.label,
    createdAt: new Date(row.created_at),
    sizeBytes: row.size_bytes,
    ...parseCheckpointMeta(row.meta),
    storageKey: row.storage_key,
  };
}

export async function readCheckpointById(
  db: ImpQueries,
  id: string,
): Promise<CheckpointRecord | undefined> {
  const row = await selectCheckpoints(db).where('artifacts.id', '=', id).executeTakeFirst();

  return row === undefined ? undefined : toCheckpointRecord(row);
}

export async function listCheckpoints(db: ImpQueries, impId: string): Promise<CheckpointRecord[]> {
  const rows = await selectCheckpoints(db)
    .where('artifacts.origin_imp_id', '=', impId)
    .orderBy('artifacts.created_at', 'desc')
    .orderBy('artifacts.id', 'desc')
    .execute();

  return rows.map((row) => toCheckpointRecord(row));
}

export async function readCheckpoint(
  db: ImpQueries,
  impId: string,
  ref: string,
): Promise<CheckpointRecord | undefined> {
  const row = await selectCheckpoints(db)
    .where('artifacts.origin_imp_id', '=', impId)
    .where((eb) => eb.or([eb('artifacts.id', '=', ref), eb('file_holds.label', '=', ref)]))
    .executeTakeFirst();

  return row === undefined ? undefined : toCheckpointRecord(row);
}

export async function appendCheckpointEvent(
  db: ImpQueries,
  at: number,
  ev: 'CheckpointAdded' | 'CheckpointRemoved',
  checkpoint: CheckpointRecord,
): Promise<void> {
  const imp = await readImpById(db, checkpoint.impId);

  if (imp === undefined) {
    return;
  }

  await appendImpEvent(db, { ev, name: imp.name, checkpoint, imp }, at);
}

export interface CheckpointDetailRecord {
  readonly checkpoint: CheckpointRecord;
  readonly isPinned: boolean;

  // the sealed manifest's digest, null while the checkpoint seals
  readonly digest: string | null;
}

export async function readCheckpointDetails(
  db: ImpQueries,
  checkpoints: readonly CheckpointRecord[],
  pinnedIDs: ReadonlySet<string>,
): Promise<CheckpointDetailRecord[]> {
  if (checkpoints.length === 0) {
    return [];
  }

  const digests = await db
    .selectFrom('artifacts')
    .select(['id', 'digest'])
    .where(
      'id',
      'in',
      checkpoints.map((checkpoint) => checkpoint.id),
    )
    .execute();

  const digestById = new Map(digests.map((row) => [row.id, row.digest]));

  return checkpoints.map((checkpoint) => ({
    checkpoint,
    isPinned: pinnedIDs.has(checkpoint.id),
    digest: digestById.get(checkpoint.id) ?? null,
  }));
}

// Those of the pinned checkpoints that no imp holds any longer: their imp was removed, or let the
// checkpoint go.
export async function listKeptCheckpoints(
  db: ImpQueries,
  pinnedIDs: readonly string[],
): Promise<CheckpointDetailRecord[]> {
  if (pinnedIDs.length === 0) {
    return [];
  }

  const held = selectCheckpoints(db).clearSelect().select('artifacts.id');

  const rows = await db
    .selectFrom('artifacts')
    .select([...FILE_COLUMNS, 'artifacts.digest'])
    .where('artifacts.state', '=', 'ready')
    .where('artifacts.id', 'in', [...pinnedIDs])
    .where('artifacts.id', 'not in', held)
    .orderBy('artifacts.created_at', 'desc')
    .orderBy('artifacts.id', 'desc')
    .execute();

  return rows.map((row) => ({
    checkpoint: toCheckpointRecord({ ...row, label: null }),
    isPinned: true,
    digest: row.digest,
  }));
}

// every checkpoint of the host that an imp or a pin keeps
export function listCheckpointFiles(db: ImpQueries) {
  return db
    .selectFrom('artifacts')
    .select(['artifacts.id', 'artifacts.storage_key as storageKey'])
    .where('artifacts.kind', '=', 'checkpoint')
    .where('artifacts.state', '=', 'ready')
    .where('artifacts.id', 'in', (eb) =>
      eb
        .selectFrom('file_holds')
        .select('file_holds.artifact_id')
        .where('file_holds.holder', 'like', `${IMP_HOLDER_PREFIX}%`),
    )
    .orderBy('artifacts.id')
    .execute();
}

// the imps that hold checkpoints and have no row any more
export async function listGoneImpIDs(db: ImpQueries): Promise<string[]> {
  const holds = await db
    .selectFrom('file_holds')
    .select('holder')
    .distinct()
    .where('holder', 'like', `${IMP_HOLDER_PREFIX}%`)
    .where('holder', 'not like', `${PIN_HOLDER_PREFIX}%`)
    .execute();

  const imps = await db.selectFrom('imps').select('id').execute();

  const impIDs = new Set<string>(imps.map((imp) => imp.id));

  return holds
    .map((hold) => hold.holder.slice(IMP_HOLDER_PREFIX.length))
    .filter((id) => !impIDs.has(id));
}

export function toApiCheckpointDetail(detail: Readonly<CheckpointDetailRecord>): CheckpointDetail {
  return {
    ...toApiCheckpoint(detail.checkpoint),
    pinned: detail.isPinned,
    digest: detail.digest,
  };
}

export function toApiKeptCheckpoint(detail: Readonly<CheckpointDetailRecord>): KeptCheckpoint {
  return { ...toApiCheckpointDetail(detail), originImpId: detail.checkpoint.impId };
}
