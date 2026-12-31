import { getErrorMessage } from '@impz/shared';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import type { VmHandle } from '../../../vm/imps-contract/vm-handle';
import { shrinkGuest } from '../../../vm/memory/shrink-guest';
import type { HeldRecord } from '../../turns/types';
import { readPluggedMib } from './read-plugged-mib';
import type { SleepsDependencies } from './types';

const SHRINK_LIMIT_MS = 2000;

// Takes back what the guest holds plugged and doesn't use, so its memory file is smaller. Returns
// what it still holds, or null for a guest that can't plug any.
export async function shrinkForSleep(
  deps: Pick<SleepsDependencies, 'now' | 'pluggedSizes' | 'sleep' | 'swapActivity' | 'vms'>,
  imp: HeldRecord,
  handle: VmHandle,
): Promise<number | null> {
  const hotplug = deps.vms.hotplug;

  if (imp.maxMemoryMib <= imp.memoryMib || hotplug === null) {
    return null;
  }

  try {
    const shrunk = await shrinkGuest(hotplug, handle, {
      timeLimitMs: SHRINK_LIMIT_MS,
      now: deps.now,
      sleep: deps.sleep,
      isHeld: (guest) => {
        deps.swapActivity.observe(imp.id, guest, deps.now());

        return deps.swapActivity.isHolding(imp.id, deps.now());
      },
    });

    deps.pluggedSizes.write(imp.id, shrunk.pluggedMib);

    return shrunk.pluggedMib;
  } catch (error) {
    getImpdLogger('imps')
      .with({ imp: imp.name })
      .warning('no shrink before the sleep: {error}', { error: getErrorMessage(error) });

    return readPluggedMib(deps, imp, handle);
  }
}
