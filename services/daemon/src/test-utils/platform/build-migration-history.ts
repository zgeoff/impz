import { durableMigrations } from '@impz/durable';
import { MIGRATIONS } from '../../platform/db/run-migrations';

// The earliest database that restore-db.sh can authenticate predates retained handovers.
export function buildMigrationHistory(version: 'legacy' | 'current' = 'legacy'): string {
  const rows = (names: readonly string[], legacyEnd: string) =>
    names
      .filter((name) => version === 'current' || name <= legacyEnd)
      .toSorted()
      .map((name) => `('${name}', '2026-01-01')`)
      .join(',');

  const impd = rows(Object.keys(MIGRATIONS), '080_add_imp_service_ports');
  const durable = rows(Object.keys(durableMigrations), 'durable_003_create_reconcilers');

  return `CREATE TABLE kysely_migration(name TEXT PRIMARY KEY,timestamp);
    INSERT INTO kysely_migration VALUES ${impd};
    CREATE TABLE kysely_migration_durable(name TEXT PRIMARY KEY,timestamp);
    INSERT INTO kysely_migration_durable VALUES ${durable};`;
}
