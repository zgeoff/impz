import { REGISTERED_MIGRATIONS } from '../../impd/registered-migrations';
import type { ImpQueries } from '../../platform/db/open-database';
import { runMigrationsTo } from '../../platform/db/run-migrations';

export async function seedFutureMigration(db: ImpQueries): Promise<void> {
  await runMigrationsTo(db, '999_from_a_newer_impd', {
    ...REGISTERED_MIGRATIONS,
    '999_from_a_newer_impd': { up: () => Promise.resolve() },
  });
}
