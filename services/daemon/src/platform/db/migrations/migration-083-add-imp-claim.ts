import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import type { NoTables } from './no-tables';

export const MIGRATION_083_ADD_IMP_CLAIM: Migration = {
  async up(db: Kysely<NoTables>) {
    await sql`ALTER TABLE imps ADD COLUMN claim_feature TEXT`.execute(db);
    await sql`ALTER TABLE imps ADD COLUMN claim_key TEXT`.execute(db);
    await sql`ALTER TABLE imps ADD COLUMN claim_owner_may TEXT`.execute(db);
    await sql`ALTER TABLE imps ADD COLUMN claim_hidden INTEGER`.execute(db);

    // SQLite accepts a null CHECK result. Test types explicitly so a missing field cannot pass.
    await sql`
      ALTER TABLE imps ADD COLUMN claim_refusal TEXT CHECK (
        (claim_feature IS NULL AND claim_key IS NULL AND claim_owner_may IS NULL
          AND claim_hidden IS NULL AND claim_refusal IS NULL)
        OR (
          typeof(claim_feature) = 'text' AND length(trim(claim_feature)) > 0
          AND typeof(claim_key) = 'text' AND length(trim(claim_key)) > 0
          AND typeof(claim_owner_may) = 'text' AND claim_owner_may IN ('run','keep','remove')
          AND typeof(claim_hidden) = 'integer' AND claim_hidden IN (0,1)
          AND typeof(claim_refusal) = 'text'
          AND CASE WHEN json_valid(claim_refusal) THEN
            json_extract(claim_refusal, '$.kind') IS 'refused'
            AND json_type(claim_refusal, '$.code') IS 'text'
            AND json_type(claim_refusal, '$.message') IS 'text'
            AND json_remove(claim_refusal, '$.kind', '$.code', '$.message', '$.data') = '{}'
          ELSE 0 END
        )
      )
    `.execute(db);
  },
};
