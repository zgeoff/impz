import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import type { NoTables } from './no-tables';

// A set ticket records the logical length of the disk that its move carries, beside the `bytes` of
// data the move transfers. A sparse disk's length is far over its data, and the receiver bounds the
// set's declared size and the header's disk by the length, and its room by the data.
export const MIGRATION_068_ADD_SET_TICKET_DISK_BYTES: Migration = {
  async up(db: Kysely<NoTables>) {
    await sql`ALTER TABLE move_tickets ADD COLUMN "disk_bytes" integer`.execute(db);
  },
};
