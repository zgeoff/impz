import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import type { NoTables } from './no-tables';

// A row keeps the project its imp had, so a grant on that project still reaches the row after the
// imp is destroyed. A row of an imp that is already gone has no project to recover.
export const MIGRATION_058_ADD_BROKER_AUDIT_IMP_PROJECT: Migration = {
  async up(db: Kysely<NoTables>) {
    await db.transaction().execute(async (trx) => {
      await sql`ALTER TABLE broker_audit ADD COLUMN imp_project text`.execute(trx);

      await sql`
        UPDATE broker_audit
        SET imp_project = (SELECT imps.project FROM imps WHERE imps.id = broker_audit.imp_id)
      `.execute(trx);
    });
  },
};
