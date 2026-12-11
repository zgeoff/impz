import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import type { NoTables } from './no-tables';

// A set ticket records the form of the disk that the receiver picked at open, and for a `zfs send`
// stream the most bytes the stream may take, which the receive holds as its dataset's quota.
export const MIGRATION_074_ADD_SET_TICKET_FORMAT: Migration = {
  async up(db: Kysely<NoTables>) {
    await sql`
      ALTER TABLE move_tickets ADD COLUMN "format" text NOT NULL DEFAULT 'disk'
        check (format IN ('disk', 'zfs-stream'))
    `.execute(db);

    await sql`
      ALTER TABLE move_tickets ADD COLUMN "stream_bytes" integer
        check (stream_bytes IS NULL OR stream_bytes > 0)
    `.execute(db);
  },
};
