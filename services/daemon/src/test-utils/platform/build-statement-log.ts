import { hookSQLiteStatements } from '@zgeoff/mcp-auth/testing';
import type { DirectImpDatabase } from '../../core/events/open-imp-database';
import { collectWriteTransaction } from './collect-write-transaction';

// Records each statement the database runs from now on, `begin` and `commit` included, so a test
// can read which statements one transaction held.
export function buildStatementLog(db: DirectImpDatabase) {
  const statements: string[] = [];

  hookSQLiteStatements(db.sqlite, (statement) => {
    statements.push(statement);
  });

  return {
    statements,
    readWriteTransaction: (table: string): string[] => collectWriteTransaction(statements, table),
  };
}
