import { join } from 'node:path';
import { runCommand, runStreamed } from '@impz/process-bun';
import { systemClock } from '@zgeoff/std';
import type { Config } from './config';
import { openImpDatabase } from './core/events/open-imp-database';
import { createImpd } from './impd/create-impd';
import type { Impd } from './impd/create-impd';
import { openHostDatabase, requireCompatibleHostDatabase } from './impd/open-host-database';
import { REGISTERED_MIGRATIONS } from './impd/registered-migrations';
import type { ImpdShutdown } from './impd/types';
import { setupLogging } from './platform/process/setup-logging';

export function startImpd(config: Config, shutdown: ImpdShutdown): Promise<Impd> {
  setupLogging(['imp']);

  return createImpd(config, {
    clock: systemClock,
    shutdown,
    openDatabase: (path, now) => openImpDatabase(path, now, undefined, REGISTERED_MIGRATIONS),
    openHostDatabase,
    operationIds: { next: (nowMs) => Bun.randomUUIDv7('hex', nowMs) },
    fetch,
    runCommand,
    runStreamed,
    spawn: Bun.spawn,
    spawnSync: Bun.spawnSync,
  });
}

export function runDatabaseCheck(dataDir: string): Promise<void> {
  return requireCompatibleHostDatabase(join(dataDir, 'db', 'imp.sqlite'), { runCommand });
}
