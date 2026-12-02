import type { InstanceState } from '../backends/firecracker/firecracker-client';
import type { VmRunner } from '../backends/firecracker/vm-runner';
import type { ImpVmPaths } from '../storage/vm-paths';

// Firecracker answers nothing on GET / while it loads a large snapshot.
export const STATE_WAIT_MS = 10_000;
const STATE_RETRY_MS = 250;

export async function readStateWithin(
  runner: Pick<VmRunner, 'readVmState'>,
  paths: ImpVmPaths,
  waitMs: number,
): Promise<InstanceState | null> {
  const deadline = Date.now() + waitMs;

  for (;;) {
    const state = await runner.readVmState(paths);

    if (state !== null || Date.now() >= deadline) {
      return state;
    }

    await Bun.sleep(STATE_RETRY_MS);
  }
}
