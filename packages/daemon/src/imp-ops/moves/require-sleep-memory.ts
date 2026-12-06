import { formatImpRef } from '@impz/api';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { SleepMemory, SleepMemoryRecord } from '../../vm/sleep/types';

export async function requireSleepMemory(
  deps: Readonly<{ sleepMemory: Pick<SleepMemory, 'read'> }>,
  imp: Readonly<ImpRecord>,
): Promise<SleepMemoryRecord> {
  const memory = await deps.sleepMemory.read(imp.id);

  if (memory === null) {
    throw new Error(`${formatImpRef(imp)} has no memory snapshot to move`);
  }

  return memory;
}
