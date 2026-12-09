import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import type { NoTables } from './no-tables';

// A trusted host may carry the URL that a move to it is sent to. A receiver's ticket records its
// kind: `stream` for the legacy move stream, `set` for a ticket that `open` minted. A set ticket
// keeps its secret, so the receiver can read the set after a restart.
export const MIGRATION_067_ADD_HOST_URLS_AND_SET_TICKETS: Migration = {
  async up(db: Kysely<NoTables>) {
    await sql`ALTER TABLE trusted_issuers ADD COLUMN "url" text`.execute(db);

    await sql`
      ALTER TABLE move_tickets
        ADD COLUMN "kind" text not null default 'stream' check (kind IN ('stream', 'set'))
    `.execute(db);

    await sql`ALTER TABLE move_tickets ADD COLUMN "set_secret" text`.execute(db);
  },
};
