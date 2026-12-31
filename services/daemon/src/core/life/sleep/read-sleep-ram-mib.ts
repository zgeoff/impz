import type { VmHandle } from '../../../vm/imps-contract/vm-handle';
import type { SleepsDependencies } from './types';

// With IMP_KSM a sleep records the unshared size instead of the Pss, since a wake splits what KSM
// merged.
export async function readSleepRamMib(
  deps: Pick<SleepsDependencies, 'config' | 'host'>,
  handle: VmHandle,
): Promise<number | null> {
  if (deps.config.ksm !== null) {
    return deps.host.readUnsharedRamMib(handle);
  }

  const ram = await deps.host.readVmRam(handle);

  return ram?.ramMib ?? null;
}
