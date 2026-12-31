import type { ImpDatabase } from '../../../platform/db/open-database';
import { readBootedVmIds } from '../../../vm/runtime/read-booted-vm-ids';
import { readHeldVmIds } from '../../../vm/runtime/read-held-vm-ids';
import { readOpenMemoryCaptures } from '../../../vm/runtime/read-open-memory-captures';
import { readOpenSleeps } from '../../../vm/runtime/read-open-sleeps';
import { readOpenWakes } from '../../../vm/runtime/read-open-wakes';
import type { OperationVMs } from './types';

export async function readOperationVMs(db: ImpDatabase): Promise<OperationVMs> {
  const held = await readHeldVmIds(db);
  const booted = await readBootedVmIds(db);
  const wakes = await readOpenWakes(db);
  const sleeps = await readOpenSleeps(db);
  const captures = await readOpenMemoryCaptures(db);

  return {
    held,
    booted,
    wakes: new Set(wakes.map((wake) => wake.vmId)),
    sleeps: new Set(sleeps.map((sleep) => sleep.vmId)),
    captures: new Set(captures.map((capture) => capture.vmId)),
  };
}
