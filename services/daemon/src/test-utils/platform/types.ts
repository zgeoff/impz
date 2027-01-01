import type { DirectImpDatabase, LoggedDatabase } from '../../core/events/open-imp-database';

export interface SeedDeps {
  readonly db: LoggedDatabase;
}

export interface DirectSeedDeps {
  readonly db: DirectImpDatabase;
}
