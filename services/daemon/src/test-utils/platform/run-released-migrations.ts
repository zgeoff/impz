import { durableMigrations } from '@impz/durable';
import { Migrator } from 'kysely/migration';
import type { DirectImpDatabase } from '../../core/events/open-imp-database';
import { REGISTERED_MIGRATIONS } from '../../impd/registered-migrations';
import { runMigrationsTo } from '../../platform/db/run-migrations';

// Brings a new database to the schema that v9.0.0-rc.16 leaves
export async function runReleasedMigrations(db: DirectImpDatabase): Promise<void> {
  await runMigrationsTo(db, '081_retain_handovers', REGISTERED_MIGRATIONS);

  const durable = new Migrator({
    db,
    provider: { getMigrations: () => Promise.resolve(durableMigrations) },
    migrationTableName: 'kysely_migration_durable',
    migrationLockTableName: 'kysely_migration_durable_lock',
  });

  const result = await durable.migrateToLatest();

  if (result.error !== undefined) {
    throw new Error('cannot run the durable migrations', { cause: result.error });
  }
}
