import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import type { NoTables } from './no-tables';

// `part_digests` holds each part's digest and size by part name, written by the seal, a publish and a
// fetch, so a read of a set never hashes a file. `set_indexes` holds the index of a set that this
// host published to its own store, under the holder that keeps the set's artifacts.
export const MIGRATION_065_ADD_SET_INDEXES_AND_PART_DIGESTS: Migration = {
  async up(db: Kysely<NoTables>) {
    await sql`
      ALTER TABLE artifacts ADD COLUMN part_digests text
        check (part_digests IS NULL OR (json_valid(part_digests) AND json_type(part_digests) = 'object'))
    `.execute(db);

    await sql`
      CREATE TABLE set_indexes (
        "name" text not null primary key,
        "index_json" text not null check (json_valid(index_json) AND json_type(index_json) = 'object'),
        "digest" text not null,
        "holder" text not null,
        "created_at" integer not null
      )
    `.execute(db);
  },
};
