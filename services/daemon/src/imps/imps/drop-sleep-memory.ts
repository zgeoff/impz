import { rmSync } from 'node:fs';
import type { ImpDisk, ImpVms } from './imp-context';

// The imp has no sleep memory: the artifact loses its tag and the imp's hold, so retention takes
// it, and the imp's snapshot folder goes with the record of the blocks its page handler served.
export async function dropSleepMemory(
  context: Pick<ImpDisk, 'sleepMemory'> & Pick<ImpVms, 'findPaths'>,
  impId: string,
  keptTemplateID?: string,
): Promise<void> {
  await context.sleepMemory.drop(impId, keptTemplateID);

  rmSync(context.findPaths(impId).snapshotDir, { recursive: true, force: true });
}
