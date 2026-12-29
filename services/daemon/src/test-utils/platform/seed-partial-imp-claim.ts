import type { DirectSeedDeps } from './types';

export function seedPartialImpClaim(deps: DirectSeedDeps, impID: string, key: string): void {
  // A damaged row that holds a claim key alone, which SQLite's CHECK normally rejects.
  const sqlite = deps.db.sqlite;

  sqlite.run('PRAGMA ignore_check_constraints = ON');

  try {
    sqlite.run('UPDATE imps SET claim_key = ? WHERE id = ?', [key, impID]);
  } finally {
    sqlite.run('PRAGMA ignore_check_constraints = OFF');
  }
}
