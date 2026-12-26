import { openDatabase } from '../platform/db/open-database';
import type { ImpDatabase } from '../platform/db/open-database';
import { getImpdLogger } from '../platform/process/get-impd-logger';

export function openHostDatabase(path: string, now: () => number): Promise<ImpDatabase> {
  return openDatabase(path, now, reportWorkerLoss);
}

function reportWorkerLoss(error: Error): never {
  // Let the supervisor restart impd and recover the durable operations from disk.
  try {
    getImpdLogger('storage').fatal('lost the SQLite worker: {error}', { error: error.message });
  } finally {
    process.exit(1);
  }
}
