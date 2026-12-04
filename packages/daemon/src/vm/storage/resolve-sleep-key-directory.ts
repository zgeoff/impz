import { join } from 'node:path';
import type { ParsedStorageKey } from './parse-storage-key';

type SleepKey = Extract<ParsedStorageKey, { kind: 'legacy-sleep' | 'sleep-stage' }>;

// The folder of a sleep key: the imp's snapshot folder for its sleep memory, and a folder of its
// own inside it for a sleep that has not committed.
export function resolveSleepKeyDirectory(parsed: Readonly<SleepKey>, snapshotDir: string): string {
  return parsed.kind === 'legacy-sleep'
    ? snapshotDir
    : join(snapshotDir, `stage-${parsed.operationId}`);
}

// the files that a removal of an imp's sleep memory takes; the blocks its page handler served stay,
// because the next sleep replaces them
export const LEGACY_SLEEP_FILES = ['vmstate', 'mem', 'meta.json', 'meta.json.loading'] as const;
