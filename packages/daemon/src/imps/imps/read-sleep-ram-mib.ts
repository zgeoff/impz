import { findImpHandle } from './find-imp-handle';
import type { ImpHost } from './imp-context';
import type { LockedImp } from './imp-lock';

// With IMP_KSM a sleep records the unshared size instead of the Pss, since a wake splits what KSM
// merged.
export async function readSleepRamMib(
  context: Pick<ImpHost, 'config' | 'host'>,
  imp: LockedImp,
): Promise<number | null> {
  const handle = findImpHandle(imp);

  if (handle === null) {
    return null;
  }

  if (context.config.ksm !== null) {
    return context.host.readUnsharedRamMib(handle);
  }

  const ram = await context.host.readVmRam(handle);

  return ram?.ramMib ?? null;
}
