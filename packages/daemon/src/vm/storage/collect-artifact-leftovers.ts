import { parseStageKey } from './artifacts/parse-stage-key';
import type { LiveStorage } from './storage-backend';

export interface ArtifactLeftovers {
  // the staging of an operation that no longer runs, which never holds a committed artifact
  readonly staging: readonly string[];

  // a key that no row and no operation names, which follows the orphan rule
  readonly unknown: readonly string[];
}

export function collectArtifactLeftovers(
  keys: readonly string[],
  live: Pick<LiveStorage, 'artifactKeys' | 'openOperationIds'>,
): ArtifactLeftovers {
  const staging: string[] = [];
  const unknown: string[] = [];

  for (const key of keys) {
    const stage = parseStageKey(key);

    if (stage !== null) {
      if (!live.openOperationIds.has(stage.operationId)) {
        staging.push(key);
      }
    } else if (!live.artifactKeys.has(key)) {
      unknown.push(key);
    }
  }

  return { staging, unknown };
}
