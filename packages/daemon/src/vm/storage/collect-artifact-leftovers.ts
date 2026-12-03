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
    // a key that a row names holds a committed artifact, whatever the key looks like
    if (live.artifactKeys.has(key)) {
      continue;
    }

    const stage = parseStageKey(key);

    if (stage === null) {
      unknown.push(key);
    } else if (!live.openOperationIds.has(stage.operationId)) {
      staging.push(key);
    }
  }

  return { staging, unknown };
}
