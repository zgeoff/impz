import type { DirectImpDatabase, ImpDatabase } from '../../platform/db/open-database';

export interface SeedDeps {
  readonly db: ImpDatabase;
}

export interface DirectSeedDeps {
  readonly db: DirectImpDatabase;
}
