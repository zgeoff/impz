import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import type { NoTables } from './no-tables';

// A rebuild of `imps` would drop its backup triggers, and a restore compares their text.
export const MIGRATION_104_DROP_UNREAD_DATA: Migration = {
  async up(db: Kysely<NoTables>) {
    await sql`DROP TABLE move_send_reads`.execute(db);
    await sql`DROP TABLE move_sends`.execute(db);
    await sql`DROP TABLE move_tickets`.execute(db);
    await sql`DROP TABLE set_indexes`.execute(db);
    await sql`DROP TABLE checkpoints`.execute(db);
    await sql`DROP TABLE imp_legacy_vms`.execute(db);
    await sql`ALTER TABLE imps DROP COLUMN image_id`.execute(db);
    await sql`ALTER TABLE imps DROP COLUMN egress_policy`.execute(db);
    await sql`ALTER TABLE imps DROP COLUMN egress_allow`.execute(db);
    await sql`ALTER TABLE imps DROP COLUMN memory_fork_pending`.execute(db);
    await sql`ALTER TABLE imps DROP COLUMN oops_boot_id`.execute(db);
    await sql`ALTER TABLE imps DROP COLUMN kind`.execute(db);
  },
};
