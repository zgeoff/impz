import * as z from 'zod';
import type { ImpQueries } from '../../platform/db/open-database';
import { CheckpointIdentitySchema } from './checkpoint-identity-schema';

interface SavedCheckpoint {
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

const FILE_COLUMNS = [
  'artifacts.id',
  'artifacts.origin_imp_id',
  'artifacts.storage_key',
  'artifacts.meta',
  'artifacts.size_bytes',
  'artifacts.created_at',
] as const;

// Reads the saved disks of imps through one connection. Whoever keeps them for an imp holds them
// under a prefix of its own, with the imp's ID after it.
export function buildCheckpointReader(db: ImpQueries) {
  return {
    // Those that their imp still holds, newest first. Saved files can outlive that hold, because
    // others hold them too.
    listHeld: async (
      holderPrefix: string,
      filter: Readonly<{ id?: string; impID?: string }>,
    ): Promise<SavedCheckpoint[]> => {
      let query = selectHeld(db, holderPrefix).select([...FILE_COLUMNS, 'file_holds.label']);

      if (filter.id !== undefined) {
        query = query.where('artifacts.id', '=', filter.id);
      }

      if (filter.impID !== undefined) {
        query = query.where('artifacts.origin_imp_id', '=', filter.impID);
      }

      const rows = await query
        .orderBy('artifacts.created_at', 'desc')
        .orderBy('artifacts.id', 'desc')
        .execute();

      return rows.map((row) => toSavedCheckpoint(row));
    },

    // those of the IDs that their imp holds no longer, newest first
    listUnheld: async (
      holderPrefix: string,
      ids: readonly string[],
    ): Promise<{ checkpoint: SavedCheckpoint; digest: string | null }[]> => {
      if (ids.length === 0) {
        return [];
      }

      const held = selectHeld(db, holderPrefix).select('artifacts.id');

      const rows = await db
        .selectFrom('artifacts')
        .select([...FILE_COLUMNS, 'artifacts.digest'])
        .where('artifacts.state', '=', 'ready')
        .where('artifacts.id', 'in', [...ids])
        .where('artifacts.id', 'not in', held)
        .orderBy('artifacts.created_at', 'desc')
        .orderBy('artifacts.id', 'desc')
        .execute();

      return rows.map((row) => ({
        checkpoint: toSavedCheckpoint({ ...row, label: null }),
        digest: row.digest,
      }));
    },

    // every one that a holder with the prefix keeps, whatever follows the prefix
    listFiles: (holderPrefix: string) =>
      db
        .selectFrom('artifacts')
        .select(['artifacts.id', 'artifacts.storage_key as storageKey'])
        .where('artifacts.kind', '=', 'checkpoint')
        .where('artifacts.state', '=', 'ready')
        .where('artifacts.id', 'in', (eb) =>
          eb
            .selectFrom('file_holds')
            .select('file_holds.artifact_id')
            .where('file_holds.holder', 'like', `${holderPrefix}%`),
        )
        .orderBy('artifacts.id')
        .execute(),

    listHolders: async (holderPrefix: string): Promise<string[]> => {
      const holds = await db
        .selectFrom('file_holds')
        .select('holder')
        .distinct()
        .where('holder', 'like', `${holderPrefix}%`)
        .execute();

      return holds.map((hold) => hold.holder);
    },

    // null for files that aren't sealed yet
    readDigests: async (ids: readonly string[]): Promise<ReadonlyMap<string, string | null>> => {
      if (ids.length === 0) {
        return new Map();
      }

      const rows = await db
        .selectFrom('artifacts')
        .select(['id', 'digest'])
        .where('id', 'in', ids)
        .execute();

      return new Map(rows.map((row) => [row.id, row.digest]));
    },
  };
}

function selectHeld(db: ImpQueries, holderPrefix: string) {
  return db
    .selectFrom('artifacts')
    .innerJoin('file_holds', 'file_holds.artifact_id', 'artifacts.id')
    .where('artifacts.kind', '=', 'checkpoint')
    .where('artifacts.state', '=', 'ready')
    .where((eb) => {
      const origin = eb.ref('artifacts.origin_imp_id');

      return eb('file_holds.holder', '=', eb(eb.val(holderPrefix), '||', origin));
    });
}

interface SavedCheckpointRow {
  readonly id: string;
  readonly origin_imp_id: string | null;
  readonly storage_key: string;
  readonly meta: string | null;
  readonly size_bytes: number;
  readonly created_at: number;
  readonly label: string | null;
}

function toSavedCheckpoint(row: Readonly<SavedCheckpointRow>): SavedCheckpoint {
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
