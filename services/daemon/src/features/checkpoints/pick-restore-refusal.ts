import { buildRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { HeldFacts } from './types';

const RESTORABLE = ['running', 'sleeping', 'stopped', 'error'] as const;

// Why the imp in this state can't take back a disk, or null
export function pickRestoreRefusal(imp: Pick<HeldFacts, 'state' | 'vmID'>): Refused | null {
  if (imp.state === 'creating') {
    return buildRefused(
      'INVALID_STATE',
      `cannot restore an imp that is ${imp.state} (allowed: ${RESTORABLE.join(', ')})`,
      { state: imp.state, allowed: RESTORABLE },
    );
  }

  if (imp.state !== 'running' && imp.vmID !== null) {
    return buildRefused('VM_ALIVE', 'Stop the surviving VM before restoring its disk.');
  }

  return null;
}
