import type { openTableCore } from '../core/tables/open-table-core';
import type { WatchdogDeps } from './create-parts';
import type { PART_COLUMNS } from './generated-parts/part-columns';
import type { WatchdogAssembly } from './types';

interface WatchdogCore extends Pick<
  Awaited<ReturnType<typeof openTableCore<typeof PART_COLUMNS>>>,
  'imps' | 'readViewImps' | 'openHolds' | 'files' | 'transact'
> {
  readonly stopping: WatchdogDeps['stopping'];
}

export function wireWatchdogDeps(core: WatchdogCore, watchdog: WatchdogAssembly): WatchdogDeps {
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
