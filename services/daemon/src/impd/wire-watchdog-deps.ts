import type { Config } from '../config';
import type { openTableCore } from '../core/tables/open-table-core';
import type { buildWatchdogDrivers } from './build-watchdog-drivers';
import type { WatchdogDeps } from './create-guest-parts';
import type { PART_COLUMNS } from './generated-parts/part-columns';

interface WatchdogCore extends Pick<
  Awaited<ReturnType<typeof openTableCore<typeof PART_COLUMNS>>>,
  'imps' | 'readViewImps' | 'openHolds' | 'files' | 'transact'
> {
  readonly stopping: WatchdogDeps['stopping'];
}

interface WatchdogParts extends ReturnType<typeof buildWatchdogDrivers> {
  readonly settings: Pick<Config, 'watchdogTimeoutS' | 'watchdogAction'>;
  readonly now: () => number;
}

export function wireWatchdogDeps(core: WatchdogCore, watchdog: WatchdogParts): WatchdogDeps {
  return {
    ...watchdog,
    imps: core.imps,
    readViewImps: core.readViewImps,
    stopping: core.stopping,
    holds: core.openHolds('watchdog'),
    files: { ...core.files, listFiles: watchdog.listFiles },
    transact: core.transact,
  };
}
