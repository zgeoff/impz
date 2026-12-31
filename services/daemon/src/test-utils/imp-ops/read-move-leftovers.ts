import { readOpenOperations } from '@impz/durable';
import type { TestImpd } from '@impz/testing/stand-in/start-test-impd';
import { runSql } from '../platform/run-sql';

export const NOTHING_LEFT = { holds: 0, claims: 0, operations: 0, arrivals: 0 };

// What a move still keeps on a host, which is nothing once its ticket has ended
export async function readMoveLeftovers(host: Pick<TestImpd, 'db'>): Promise<typeof NOTHING_LEFT> {
  const holds = await runSql(
    host.db,
    "SELECT holder FROM artifact_holders WHERE holder LIKE 'set:ticket/%'",
  );

  const claims = await runSql(host.db, 'SELECT id FROM imps WHERE claim_key IS NOT NULL');
  const operations = await readOpenOperations(host.db);
  const arrivals = await runSql(host.db, 'SELECT id FROM artifact_arrivals');

  return {
    holds: holds.length,
    claims: claims.length,
    operations: operations.length,
    arrivals: arrivals.length,
  };
}
