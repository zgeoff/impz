import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import type { NoTables } from './no-tables';

export const MIGRATION_081_ADD_IMP_CLAIMS: Migration = {
  async up(db: Kysely<NoTables>) {
    await sql`
      CREATE TABLE imp_claims (
        imp_id text primary key not null references imps (id) on delete cascade,
        feature text not null,
        key text not null,
        refusal text not null check (json_valid(refusal)),
        owner_may text not null check (owner_may in ('run', 'keep', 'remove')),
        is_hidden integer not null check (is_hidden in (0, 1))
      ) STRICT
    `.execute(db);

    // no reference to the imp: a cut create removes its imp first, and its key goes after
    await sql`
      CREATE TABLE imp_create_keys (
        caller text not null,
        key text not null,
        request text not null check (json_valid(request)),
        imp_id text not null,
        left_behind text not null check (json_valid(left_behind)),
        ended_at integer,
        primary key (caller, key)
      ) STRICT
    `.execute(db);
  },
};
