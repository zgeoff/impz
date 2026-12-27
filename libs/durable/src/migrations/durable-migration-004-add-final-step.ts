import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';

export const DURABLE_MIGRATION_004_ADD_FINAL_STEP: Migration = {
  async up(db: Kysely<Record<string, never>>) {
    await db.schema.alterTable('operations').addColumn('final_step', 'text').execute();
  },
};
