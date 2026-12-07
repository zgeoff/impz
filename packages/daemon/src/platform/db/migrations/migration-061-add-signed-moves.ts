import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import { collectIssuersSharingKeys } from './collect-issuers-sharing-keys';

interface SignedMovesSnapshot {
  trusted_issuers: { issuer: string; name: string; keys: string };
}

// A ticket records the one host that may present it and its project, a send records its target,
// and `peer_nonces` holds the nonces of signed requests until they are too old to pass. A key
// trusted under several issuers is removed from each, since a move names its sender by issuer.
export const MIGRATION_061_ADD_SIGNED_MOVES: Migration = {
  async up(db: Kysely<SignedMovesSnapshot>) {
    const trusted = await db.selectFrom('trusted_issuers').select(['issuer', 'keys']).execute();

    for (const issuer of collectIssuersSharingKeys(trusted)) {
      await db.deleteFrom('trusted_issuers').where('issuer', '=', issuer).execute();
    }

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
