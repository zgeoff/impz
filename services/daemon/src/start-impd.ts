import { join } from 'node:path';
import { createStreamRunner, runCommand, runStreamed } from '@impz/process-bun';
import { systemClock } from '@zgeoff/std';
import type { Config } from './config';
import { createImpd } from './impd/create-impd';
import type { Impd } from './impd/create-impd';
import { openHostDatabase } from './impd/open-host-database';
import type { ImpdShutdown } from './impd/types';
import { openDatabase } from './platform/db/open-database';
import { requireCompatibleDatabase } from './platform/db/require-compatible-database';
import { setupLogging } from './platform/process/setup-logging';

export function startImpd(config: Config, shutdown: ImpdShutdown): Promise<Impd> {
  setupLogging();

  return createImpd(config, {
    clock: systemClock,
    shutdown,
    openDatabase,
    openHostDatabase,
    operationIds: { next: (nowMs) => Bun.randomUUIDv7('hex', nowMs) },
    fetch,
    runCommand,
    runStreamed,
    createStreamRunner,
    spawn: Bun.spawn,
    spawnSync: Bun.spawnSync,
  });
}

export function runDatabaseCheck(dataDir: string): Promise<void> {
  return requireCompatibleDatabase(join(dataDir, 'db', 'imp.sqlite'), runCommand);
}
