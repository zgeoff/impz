import type { Checkpoint, CheckpointDetail, KeptCheckpoint } from '@impz/api';
import * as z from 'zod';
import { defineCopyPart } from '../../core/definition/define-copy-part';
import { appendImpEvent } from './append-imp-event';
import { buildImpDiskHolder } from './build-imp-disk-holder';
import { CheckpointIdentitySchema } from './checkpoint-identity-schema';
import type { ImpDatabase, ImpQueries } from './open-database';
import type { LiveCheck } from './types';
import { withImpTransaction } from './with-imp-transaction';

export const checkpointsCopyPart = defineCopyPart('checkpoints', {
  twin: 'silent',
  same: 'carry',
  kept: 'carry',
});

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

export interface NewCheckpoint {
  readonly id: string;
  readonly impId: string;
  readonly label: string | null;
  readonly sizeBytes: number | null;

  readonly diskBytes?: number;

  readonly createdAt?: Date;
}

const DEFAULT_DISK_BYTES = 34_359_738_368;

const CheckpointMetaSchema = z.object({
  diskBytes: z.number().optional(),
  identity: CheckpointIdentitySchema,
});

export function parseCheckpointMeta(json: string | null) {
  const raw: unknown = json === null ? {} : JSON.parse(json);
  const meta = CheckpointMetaSchema.parse(raw);

  return {
    diskBytes: meta.diskBytes ?? DEFAULT_DISK_BYTES,
    ...(meta.identity !== undefined && { identity: meta.identity }),
  };
}

// Adopts a checkpoint whose files are in place already, at the key `<impId>/<id>` that a move or a
// restore writes them under: its artifact row, the imp's holder, the label's tag, and the event.
export function adoptCheckpoint(
  db: ImpDatabase,
  checkpoint: NewCheckpoint,
): Promise<CheckpointRecord> {
  return withImpTransaction(db, async (trx, at) => {
    const createdAt = checkpoint.createdAt?.getTime() ?? at;

    await trx
      .insertInto('artifacts')
      .values({
        id: checkpoint.id,
        kind: 'checkpoint',
        origin_imp_id: checkpoint.impId,
        parent_id: null,
        storage_key: `${checkpoint.impId}/${checkpoint.id}`,
        digest: null,
        seal_error: null,
        source_digest: null,
        state: 'ready',
        parts: JSON.stringify(['disk']),
        meta: JSON.stringify({ diskBytes: checkpoint.diskBytes ?? DEFAULT_DISK_BYTES }),
        size_bytes: checkpoint.sizeBytes ?? 0,
        created_at: createdAt,
        last_used_at: createdAt,
        seal_deferred: 1,
      })
      .execute();

    await trx
      .insertInto('artifact_holders')
      .values({ artifact_id: checkpoint.id, holder: `imp:${checkpoint.impId}` })
      .execute();

    if (checkpoint.label !== null) {
      await trx
        .insertInto('artifact_tags')
        .values({
          scope: `imp:${checkpoint.impId}`,
          name: checkpoint.label,
          artifact_id: checkpoint.id,
          alias_of: null,
          ref: null,
          created_at: null,
        })
        .execute();
    }

    const created = await readCheckpointById(trx, checkpoint.id);

    if (created === undefined) {
      throw new Error(`checkpoint ${checkpoint.id} was written and is gone`);
    }

    await appendCheckpointEvent(trx, at, 'CheckpointAdded', created);

    return created;
  });
}

function selectCheckpoints(db: ImpQueries) {
  return (
    db
      .selectFrom('artifacts')
      .leftJoin('artifact_tags', (join) =>
        join
          .onRef('artifact_tags.artifact_id', '=', 'artifacts.id')
          .on('artifact_tags.scope', 'like', 'imp:%'),
      )
      .select([
        'artifacts.id',
        'artifacts.origin_imp_id',
        'artifacts.storage_key',
        'artifacts.meta',
        'artifacts.size_bytes',
        'artifacts.created_at',
        'artifact_tags.name as label',
      ])
      .where('artifacts.kind', '=', 'checkpoint')
      .where('artifacts.state', '=', 'ready')
      .where('artifacts.origin_imp_id', 'is not', null)

      // A deleted checkpoint can outlive its imp's hold, because a fork's hold keeps its files.
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('artifact_holders')
            .select('artifact_holders.holder')
            .whereRef('artifact_holders.artifact_id', '=', 'artifacts.id')
            .where((held) =>
              held(
                'artifact_holders.holder',
                '=',
                held.fn<string>('concat', [held.val('imp:'), held.ref('artifacts.origin_imp_id')]),
              ),
            ),
        ),
      )
  );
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

export async function listMoveCheckpoints(
  db: ImpQueries,
  impId: string,
): Promise<CheckpointRecord[]> {
  const listed = await listCheckpoints(db, impId);

  return checkpointsCopyPart.pick('same', listed).value ?? [];
}

export async function readCheckpoint(
  db: ImpQueries,
  impId: string,
  ref: string,
): Promise<CheckpointRecord | undefined> {
  const row = await selectCheckpoints(db)
    .where('artifacts.origin_imp_id', '=', impId)
    .where((eb) => eb.or([eb('artifacts.id', '=', ref), eb('artifact_tags.name', '=', ref)]))
    .executeTakeFirst();

  return row === undefined ? undefined : toCheckpointRecord(row);
}

// the artifacts that the imp's disk was cloned from, which it holds apart from its own checkpoints
export async function readDiskHeldArtifactIds(db: ImpQueries, impId: string): Promise<string[]> {
  const rows = await db
    .selectFrom('artifact_holders')
    .select('artifact_id')
    .where('holder', '=', buildImpDiskHolder(impId))
    .execute();

  return rows.map((row) => row.artifact_id);
}

export async function appendCheckpointEvent(
  db: ImpQueries,
  at: number,
  ev: 'CheckpointAdded' | 'CheckpointRemoved',
  checkpoint: CheckpointRecord,
): Promise<void> {
  const imp = await db
    .selectFrom('imps')
    .select('name')
    .where('id', '=', checkpoint.impId)
    .executeTakeFirst();

  if (imp === undefined) {
    return;
  }

  await appendImpEvent(db, { ev, name: imp.name, checkpoint }, at);
}

export function toApiCheckpoint(checkpoint: CheckpointRecord): Checkpoint {
  return {
    id: checkpoint.id,
    createdAt: checkpoint.createdAt,
    diskMib: Math.ceil(checkpoint.diskBytes / 1_048_576),
    ...(checkpoint.label !== null && { label: checkpoint.label }),
    ...(checkpoint.sizeBytes !== null && { sizeBytes: checkpoint.sizeBytes }),
  };
}

export interface CheckpointDetailRecord {
  readonly checkpoint: CheckpointRecord;
  readonly isPinned: boolean;

  // the sealed manifest's digest, null while the checkpoint seals
  readonly digest: string | null;
}

export async function readCheckpointDisksForRemoval(db: ImpQueries, impId: string) {
  const records = await db
    .selectFrom('artifacts')
    .select(['artifacts.id', 'artifacts.storage_key'])
    .select((eb) =>
      eb
        .exists(
          eb
            .selectFrom('file_holds')
            .select('holder')
            .whereRef('artifact_id', '=', 'artifacts.id')
            .where('holder', '!=', `imp:${impId}`),
        )
        .as('isKept'),
    )
    .where('kind', '=', 'checkpoint')
    .where('origin_imp_id', '=', impId)
    .where('state', '=', 'ready')
    .execute();

  return records.map((record) => ({
    id: record.id,
    key: record.storage_key,
    isPinned: Boolean(record.isKept),
  }));
}

export async function readCheckpointDetails(
  db: ImpQueries,
  checkpoints: readonly CheckpointRecord[],
): Promise<CheckpointDetailRecord[]> {
  if (checkpoints.length === 0) {
    return [];
  }

  const ids = checkpoints.map((checkpoint) => checkpoint.id);

  const pins = await db
    .selectFrom('file_holds')
    .select('artifact_id')
    .where('artifact_id', 'in', ids)
    .where('holder', 'like', 'pin:%')
    .execute();

  const digests = await db
    .selectFrom('artifacts')
    .select(['id', 'digest'])
    .where('id', 'in', ids)
    .execute();

  const pinned = new Set(pins.map((row) => row.artifact_id));
  const digestById = new Map(digests.map((row) => [row.id, row.digest]));

  return checkpoints.map((checkpoint) => ({
    checkpoint,
    isPinned: pinned.has(checkpoint.id),
    digest: digestById.get(checkpoint.id) ?? null,
  }));
}

// The checkpoints that a pin keeps and no imp holds any longer: their imp was destroyed, or let
// the checkpoint go. Names an imp to list only the ones that imp took.
export async function listKeptCheckpoints(
  db: ImpQueries,
  impId: string | null,
): Promise<CheckpointDetailRecord[]> {
  const rows = await db
    .selectFrom('artifacts')
    .select([
      'artifacts.id',
      'artifacts.origin_imp_id',
      'artifacts.storage_key',
      'artifacts.meta',
      'artifacts.size_bytes',
      'artifacts.created_at',
      'artifacts.digest',
    ])
    .where('artifacts.kind', '=', 'checkpoint')
    .where('artifacts.state', '=', 'ready')
    .where('artifacts.origin_imp_id', 'is not', null)
    .$if(impId !== null, (query) => query.where('artifacts.origin_imp_id', '=', impId))
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom('file_holds')
          .select('file_holds.holder')
          .whereRef('file_holds.artifact_id', '=', 'artifacts.id')
          .where('file_holds.holder', 'like', 'pin:%'),
      ),
    )
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom('artifact_holders')
            .select('artifact_holders.holder')
            .whereRef('artifact_holders.artifact_id', '=', 'artifacts.id')
            .where((held) =>
              held(
                'artifact_holders.holder',
                '=',
                held.fn<string>('concat', [held.val('imp:'), held.ref('artifacts.origin_imp_id')]),
              ),
            ),
        ),
      ),
    )
    .orderBy('artifacts.created_at', 'desc')
    .orderBy('artifacts.id', 'desc')
    .execute();

  return rows.map((row) => ({
    checkpoint: toCheckpointRecord({ ...row, label: null }),
    isPinned: true,
    digest: row.digest,
  }));
}

// Drops the pins of a checkpoint: only `subject`'s own when one is named, and every pin otherwise.
export async function removeCheckpointPins(
  db: ImpDatabase,
  checkpointId: string,
  subject: string | null,
  check?: LiveCheck,
): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await check?.(trx);

    await trx
      .deleteFrom('file_holds')
      .where('artifact_id', '=', checkpointId)
      .where((eb) =>
        subject === null ? eb('holder', 'like', 'pin:%') : eb('holder', '=', `pin:${subject}`),
      )
      .execute();
  });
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
