import { parseStageKey } from './artifacts/parse-stage-key';
import { buildSleepStageKey } from './build-sleep-stage-key';
import { SLEEP_STAGE_PREFIX } from './constants';
import type { LiveStorage } from './storage-backend';

// A sleep stages in the snapshot folder of its imp, where the imp's jail can write. This returns
// the key of each staging folder whose operation no longer runs.
export function collectSleepStageLeftovers(
  snapshotEntries: ReadonlyMap<string, readonly string[]>,
  live: Pick<LiveStorage, 'openOperationIds'>,
): string[] {
  const keys: string[] = [];

  for (const [impId, names] of snapshotEntries) {
    for (const name of names) {
      const stage = name.startsWith(SLEEP_STAGE_PREFIX) ? parseStageKey(name) : null;

      if (stage !== null && !live.openOperationIds.has(stage.operationId)) {
        keys.push(buildSleepStageKey(impId, stage.operationId));
      }
    }
  }

  return keys;
}
