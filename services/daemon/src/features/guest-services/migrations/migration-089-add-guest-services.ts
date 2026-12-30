import { sql } from 'kysely';
import type { Migration } from 'kysely/migration';

export const MIGRATION_089_ADD_GUEST_SERVICES: Migration = {
  async up(db) {
    await sql`
      CREATE TABLE saved_services (
        imp_id TEXT NOT NULL PRIMARY KEY REFERENCES imps(id) ON DELETE CASCADE,
        run TEXT NOT NULL,
        services TEXT NOT NULL CHECK (json_valid(services) AND json_type(services) = 'array')
      )
    `.execute(db);

    await sql`
      CREATE TABLE unsettled_addresses (
        imp_id TEXT NOT NULL REFERENCES imps(id) ON DELETE CASCADE,
        service TEXT NOT NULL,
        attempt TEXT NOT NULL,
        former_port INTEGER CHECK (former_port BETWEEN 1 AND 65535),
        kind TEXT NOT NULL CHECK (kind IN ('add', 'remove')),
        may_have_sent INTEGER NOT NULL DEFAULT 0 CHECK (may_have_sent IN (0, 1)),
        PRIMARY KEY (imp_id, service)
      )
    `.execute(db);
  },
};
