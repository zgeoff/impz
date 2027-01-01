import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { readOpenOperations } from '@impz/durable';
import type { TestImpd } from '@impz/testing/stand-in/start-test-impd';
import { readLiveStorage } from '../../core/files/read-live-storage';
import { collectArtifactLeftovers } from '../../vm/storage/collect-artifact-leftovers';
import { runSql } from '../platform/run-sql';

export const NOTHING_LEFT = {
  holds: 0,
  claims: 0,
  operations: 0,
  arrivals: 0,
  reads: 0,
  views: 0,
  files: [],
};

interface MoveLeftovers extends Omit<typeof NOTHING_LEFT, 'files'> {
  // the stored files that no record names
  readonly files: readonly string[];
}

// What a move still keeps on a host, which is nothing once its ticket has ended
export async function readMoveLeftovers(
  host: Pick<TestImpd, 'db' | 'dataDir' | 'storage'>,
): Promise<MoveLeftovers> {
  const holds = await runSql(
    host.db,
    "SELECT holder FROM artifact_holders WHERE holder LIKE 'set:ticket/%'",
  );

  const reads = await runSql(
    host.db,
    "SELECT holder FROM file_holds WHERE holder LIKE 'files-open:%'",
  );

  const claims = await runSql(host.db, 'SELECT id FROM imps WHERE claim_key IS NOT NULL');
  const operations = await readOpenOperations(host.db);
  const arrivals = await runSql(host.db, 'SELECT id FROM artifact_arrivals');

  const views = join(host.dataDir, 'saved-file-reads');

  const live = await readLiveStorage(host.db);
  const keys = await host.storage.readArtifactKeys('');

  const files = collectArtifactLeftovers(keys, live);

  return {
    holds: holds.length,
    claims: claims.length,
    operations: operations.length,
    arrivals: arrivals.length,
    reads: reads.length,
    views: existsSync(views) ? readdirSync(views).length : 0,
    files: [...files.staging, ...files.unknown],
  };
}
