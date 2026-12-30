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
    ran.impd.length === Object.keys(migrations).length &&
    ran.durable.length === Object.keys(durableMigrations).length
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

  const applied = new Set(ran.map((migration) => migration.name));

  const known = Object.keys(migrations).toSorted();
  const unknown = [...applied].filter((name) => !Object.hasOwn(migrations, name));

  if (unknown.length > 0) {
    const newest = unknown.toSorted().at(-1) ?? '';
    const lastKnown = known.at(-1) ?? '';

    throw new Error(
      `the database is at migration ${newest}, newer than this impd's last, ${lastKnown}: start the impd that wrote it or a newer one, or restore an older database copy (docs/guides/operations.md#database-copy-and-restore)`,
    );
  }

  const expected = known.slice(0, ran.length);
  const missing = expected.find((name) => !applied.has(name));

  if (missing !== undefined) {
    throw new Error(
      `the database has an incomplete migration history: missing migration ${missing}`,
    );
  }

  requireMigrationOrder(ran, expected);

  return ran;
}

function requireMigrationOrder(ran: readonly RanMigration[], expected: readonly string[]): void {
  const runs = ran.map((migration) => {
    const ranAtMs = typeof migration.timestamp === 'string' ? Date.parse(migration.timestamp) : NaN;

    if (Number.isNaN(ranAtMs)) {
      throw new TypeError(
        `corrupted migrations: previously executed migration ${migration.name} has an invalid timestamp`,
      );
    }

    return { name: migration.name, ranAtMs };
  });

  const runOrder = runs
    .toSorted(
      (first, second) => first.ranAtMs - second.ranAtMs || first.name.localeCompare(second.name),
    )
    .map((run) => run.name);

  const wrong = runOrder.findIndex((name, index) => name !== expected[index]);

  if (wrong !== -1) {
    throw new Error(
      `corrupted migrations: expected ${expected[wrong]} at position ${wrong + 1}, found ${runOrder[wrong]}`,
    );
  }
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
