import type { SeedDeps } from './types';

// A value file recorded for removal while a secret still names it, which no call to the service writes.
export async function seedFileRemoval(deps: SeedDeps, valueFile: string): Promise<void> {
  await deps.db
    .insertInto('secret_file_removals')
    .values({ value_file: valueFile, created_at: deps.db.log.now() })
    .execute();
}
