import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import type { NoTables } from './no-tables';

// The issuers this host trusts, each with the public keys that prove it. `keys` is a JSON array of
// JWKs, and `kind` is host until another kind of issuer exists.
export const MIGRATION_060_ADD_TRUSTED_ISSUERS: Migration = {
  async up(db: Kysely<NoTables>) {
    await db.schema
      .createTable('trusted_issuers')
      .addColumn('issuer', 'text', (column) => column.primaryKey())
      .addColumn('kind', 'text', (column) => column.notNull())
      .addColumn('name', 'text', (column) => column.notNull().unique())
      .addColumn('keys', 'text', (column) => column.notNull())
      .addColumn('created_at', 'integer', (column) => column.notNull())
      .execute();
  },
};
