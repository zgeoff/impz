import { readImpById } from '../../../platform/db/list-imps';
import type { ImpDatabase } from '../../../platform/db/open-database';
import { toHeldRecord } from '../../turns/to-held-record';
import type { HeldRecord } from '../../turns/types';
import type { StartHookCalls } from './types';

interface AfterBootDeps {
  readonly db: ImpDatabase;
  readonly startHooks: Pick<StartHookCalls, 'runAfterStart'>;
}

// Takes the imp as it was before its boot. Tells the parts of a guest that runs since then, and
// returns the imp as they left its row.
export async function runAfterBoot(
  deps: Readonly<AfterBootDeps>,
  before: HeldRecord,
): Promise<HeldRecord> {
  const booted = await readImpById(deps.db, before.id);

  if (booted === undefined) {
    return before;
  }

  if (booted.state !== 'running' || booted.vmId === null || booted.vmId === before.vmId) {
    return toHeldRecord(before, booted);
  }

  await deps.startHooks.runAfterStart({ id: booted.id, name: booted.name, vmId: booted.vmId });

  const latest = await readImpById(deps.db, before.id);

  return toHeldRecord(before, latest ?? booted);
}
