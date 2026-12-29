import { durableMigrations } from '@impz/durable';
import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import { Migrator } from 'kysely/migration';
import type { Migration, MigrationProvider, MigrationResultSet } from 'kysely/migration';
import * as z from 'zod';
import { GENERATED_CORE_MIGRATIONS } from './generated-core-migrations';

export const CORE_MIGRATIONS: Readonly<Record<string, Migration>> = GENERATED_CORE_MIGRATIONS;
export const MIGRATIONS: Readonly<Record<string, Migration>> = CORE_MIGRATIONS;

// the durable package numbers its migrations apart from impd's, so they keep a table of their own:
// in one table, impd's next migration would sort before the durable ones that already ran
const IMPD_MIGRATION_TABLE = 'kysely_migration';
const DURABLE_MIGRATION_TABLE = 'kysely_migration_durable';

export async function runMigrations<T>(db: Kysely<T>, migrations = MIGRATIONS): Promise<void> {
  const ran = await readKnownMigrations(db, migrations);

  // Kysely's migrators check their tables and take their lock even when nothing is pending, which
  // costs each open of a migrated database about 4 ms
  if (
    isEveryMigrationRun(ran.impd, migrations) &&
    isEveryMigrationRun(ran.durable, durableMigrations)
  ) {
    return;
  }

  await runImpMigrations(db, migrations, ran.impd);

  const durable = new Migrator({
    db,
    provider: buildProvider(durableMigrations),
    migrationTableName: DURABLE_MIGRATION_TABLE,
    migrationLockTableName: `${DURABLE_MIGRATION_TABLE}_lock`,
  });

  const durableResult = await durable.migrateToLatest();

  requireMigrated(durableResult);
}

export function readKnownMigrations<T>(db: Kysely<T>, migrations = MIGRATIONS) {
  return readKnownMigrationHistory((table) => readRanMigrations(db, table), migrations);
}

export async function readKnownMigrationHistory(
  read: (table: typeof IMPD_MIGRATION_TABLE | typeof DURABLE_MIGRATION_TABLE) => Promise<unknown>,
  migrations = MIGRATIONS,
) {
  const impdRows = await read(IMPD_MIGRATION_TABLE);

  const impd = requireKnownMigrations(impdRows, migrations);

  const durableRows = await read(DURABLE_MIGRATION_TABLE);

  const durable = requireKnownMigrations(durableRows, durableMigrations);

  return { impd, durable };
}

interface RanMigration {
  readonly name: string;
  readonly timestamp: unknown;
}

// true only when Kysely would find nothing to run and nothing to refuse: it refuses a history with a
// timestamp it can't read, or one whose run order differs from the order of the names
export function isEveryMigrationRun(
  ran: readonly RanMigration[],
  migrations: Readonly<Record<string, Migration>>,
): boolean {
  const runs = ran.map((migration) => ({
    name: migration.name,
    ranAtMs:
      typeof migration.timestamp === 'string' ? new Date(migration.timestamp).getTime() : NaN,
  }));

  if (runs.some((run) => Number.isNaN(run.ranAtMs))) {
    return false;
  }

  const runOrder = runs
    .toSorted(
      (first, second) => first.ranAtMs - second.ranAtMs || first.name.localeCompare(second.name),
    )
    .map((run) => run.name);

  return Bun.deepEquals(runOrder, Object.keys(migrations).toSorted());
}

const RanMigrationsSchema = z.array(z.object({ name: z.string(), timestamp: z.unknown() }));

async function readRanMigrations<T>(db: Kysely<T>, table: string): Promise<unknown> {
  const found = await sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${table}
  `.execute(db);

  if (found.rows.length === 0) {
    return [];
  }

  const executed = await sql`SELECT name, timestamp FROM ${sql.table(table)}`.execute(db);

  return executed.rows;
}

// Kysely's own refusal names only the missing migration, not both schema versions.
function requireKnownMigrations(
  rows: unknown,
  migrations: Readonly<Record<string, Migration>>,
): readonly RanMigration[] {
  const ran = RanMigrationsSchema.parse(rows);

  const unknown = ran
    .map((migration) => migration.name)
    .filter((name) => !Object.hasOwn(migrations, name));

  if (unknown.length === 0) {
    return ran;
  }

  const newest = unknown.toSorted().at(-1) ?? '';
  const known = Object.keys(migrations).toSorted().at(-1) ?? '';

  throw new Error(
    `the database is at migration ${newest}, newer than this impd's last, ${known}: start the impd that wrote it or a newer one, or restore an older database copy (docs/guides/operations.md#database-copy-and-restore)`,
  );
}

async function runImpMigrations<T>(
  db: Kysely<T>,
  migrations: Readonly<Record<string, Migration>>,
  ran: readonly RanMigration[],
  target?: string,
): Promise<void> {
  const legacy = '081_retain_handovers';

  if (target !== undefined && target <= legacy) {
    const migrator = new Migrator({ db, provider: buildProvider(migrations) });

    const result = await migrator.migrateTo(target);

    requireMigrated(result);

    return;
  }

  // Older migrations start their own transactions. Give Kysely only those names here so it
  // cannot roll back a newer migration that another connection finished in the meantime.
  if (!ran.some((row) => row.name >= legacy)) {
    const earlier = Object.entries(migrations).filter(([name]) => name <= legacy);

    const migrator = new Migrator({ db, provider: buildProvider(Object.fromEntries(earlier)) });

    const result = await migrator.migrateToLatest();

    requireMigrated(result);
  }

  // On SQLite Kysely commits each migration separately from its marker. Keep both on one
  // connection and commit them together so an older daemon cannot open a half-upgraded database.
  await db.connection().execute(async (connection) => {
    await sql`BEGIN IMMEDIATE`.execute(connection);

    try {
      const migrator = new Migrator({ db: connection, provider: buildProvider(migrations) });

      const result =
        target === undefined ? await migrator.migrateToLatest() : await migrator.migrateTo(target);

      requireMigrated(result);

      await sql`COMMIT`.execute(connection);
    } catch (error) {
      await sql`ROLLBACK`.execute(connection);

      throw error;
    }
  });
}

function buildProvider(migrations: Readonly<Record<string, Migration>>): MigrationProvider {
  return { getMigrations: () => Promise.resolve({ ...migrations }) };
}

/* @internal */
export async function runMigrationsTo<T>(
  db: Kysely<T>,
  name: string,
  migrations: Readonly<Record<string, Readonly<Migration>>> = MIGRATIONS,
): Promise<void> {
  const rows = await readRanMigrations(db, IMPD_MIGRATION_TABLE);

  const ran = requireKnownMigrations(rows, migrations);

  await runImpMigrations(db, migrations, ran, name);
}

function requireMigrated(result: MigrationResultSet): void {
  if (result.error === undefined) {
    return;
  }

  if (result.error instanceof Error) {
    throw result.error;
  }

  throw new Error('kysely migration failed', { cause: result.error });
}
