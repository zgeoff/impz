import { join } from 'node:path';
import { SLEEP_STAGE_PREFIX } from './constants';
import type { ParsedStorageKey } from './parse-storage-key';

type SleepKey = Extract<ParsedStorageKey, { kind: 'legacy-sleep' | 'sleep-stage' }>;

// The folder of a sleep key: the imp's snapshot folder for its sleep memory, and a folder of its
// own inside it for a sleep that has not committed.
export function resolveSleepKeyDirectory(parsed: Readonly<SleepKey>, snapshotDir: string): string {
  return parsed.kind === 'legacy-sleep'
    ? snapshotDir
    : join(snapshotDir, `${SLEEP_STAGE_PREFIX}${parsed.operationId}`);
}
