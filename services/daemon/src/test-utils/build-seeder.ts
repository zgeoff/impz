import { buildImpSeeder } from './platform/build-imp-seeder';
import type { SeedDeps } from './platform/types';

export function buildSeeder(deps: SeedDeps) {
  return { ...buildImpSeeder(deps) };
}
