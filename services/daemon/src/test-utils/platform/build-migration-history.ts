import { durableMigrations } from '@impz/durable';
import { REGISTERED_MIGRATIONS } from '../../impd/registered-migrations';

// The earliest database that restore-db.sh can authenticate predates retained handovers.
export function buildMigrationHistory(version: 'legacy' | 'current' = 'legacy'): string {
  const rows = (names: readonly string[], legacyEnd: string) =>
    names
      .filter((name) => version === 'current' || name <= legacyEnd)
      .toSorted()
      .map((name) => `('${name}', '2026-01-01')`)
      .join(',');

  const impd = rows(Object.keys(REGISTERED_MIGRATIONS), '080_add_imp_service_ports');
  const durable = rows(Object.keys(durableMigrations), 'durable_003_create_reconcilers');

  return `CREATE TABLE kysely_migration(name TEXT PRIMARY KEY,timestamp);
    INSERT INTO kysely_migration VALUES ${impd};
    CREATE TABLE kysely_migration_durable(name TEXT PRIMARY KEY,timestamp);
    INSERT INTO kysely_migration_durable VALUES ${durable};`;
}
