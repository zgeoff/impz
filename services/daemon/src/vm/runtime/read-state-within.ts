import type { Clock } from '@zgeoff/std';
import type { InstanceState } from '../backends/firecracker/firecracker-client';
import type { VmRunner } from '../backends/firecracker/vm-runner';
import type { ImpVmPaths } from '../storage/vm-paths';

// Firecracker answers nothing on GET / while it loads a large snapshot.
export const STATE_WAIT_MS = 10_000;
const STATE_RETRY_MS = 250;

export async function readStateWithin(
  runner: Pick<VmRunner, 'readVmState'> & { readonly probeSharedSocket?: () => boolean },
  paths: ImpVmPaths,
  waitMs: number,
  clock: Pick<Clock, 'now' | 'sleep'>,
): Promise<InstanceState | null> {
  const deadline = clock.now() + waitMs;

  for (;;) {
    if (runner.probeSharedSocket?.() === true) {
      return null;
    }

    const state = await runner.readVmState(paths);

    if (state !== null || clock.now() >= deadline) {
      return state;
    }

    await clock.sleep(STATE_RETRY_MS);
  }
}
