import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import type { NoTables } from './no-tables';

// A move ticket records the one host that may present it and the project the imp sits in, and a
// send records the host it goes to. `peer_nonces` holds each nonce that a trusted host signed a
// request with, until the request is too old to pass, so a copy of the request is refused.
export const MIGRATION_061_ADD_SIGNED_MOVES: Migration = {
  async up(db: Kysely<NoTables>) {
    await db.schema.alterTable('move_tickets').addColumn('peer_issuer', 'text').execute();
    await db.schema.alterTable('move_tickets').addColumn('project', 'text').execute();
    await db.schema.alterTable('move_sends').addColumn('peer_issuer', 'text').execute();

    await db.schema
      .createTable('peer_nonces')
      .addColumn('issuer', 'text', (column) => column.notNull())
      .addColumn('nonce', 'text', (column) => column.notNull())
      .addColumn('expires_at', 'integer', (column) => column.notNull())
      .addPrimaryKeyConstraint('peer_nonces_pk', ['issuer', 'nonce'])
      .execute();

    await db.schema
      .createIndex('peer_nonces_expires_at')
      .on('peer_nonces')
      .column('expires_at')
      .execute();
  },
};
