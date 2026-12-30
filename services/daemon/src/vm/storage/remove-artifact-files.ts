import { existsSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { LEGACY_SLEEP_FILES } from './constants';
import { parseStorageKey } from './parse-storage-key';

export interface RemoveArtifactFilesDeps {
  readonly resolveKeyDirectory: (key: string) => string;
  readonly buildRetiredCheckpointDir: (impId: string, checkpointId: string) => string;
}

// A legacy sleep shares its imp's directory, so only its own files go. A legacy checkpoint leaves
// an empty retired parent behind, which goes too.
export function removeArtifactFiles(
  key: string,
  deps: RemoveArtifactFilesDeps,
  writeToDisk: (paths: readonly string[]) => void,
): void {
  const parsed = parseStorageKey(key);
  const directory = deps.resolveKeyDirectory(key);

  if (parsed.kind === 'legacy-sleep') {
    for (const name of LEGACY_SLEEP_FILES) {
      rmSync(join(directory, name), { force: true });
    }

    return;
  }

  rmSync(directory, { recursive: true, force: true });

  if (parsed.kind === 'artifact') {
    const parent = dirname(directory);

    // A retry may find the entry gone after a cut between removal and sync.
    if (existsSync(parent)) {
      writeToDisk([parent]);
    }
  }

  if (parsed.kind === 'legacy-checkpoint') {
    const parent = dirname(deps.buildRetiredCheckpointDir(parsed.impId, parsed.checkpointId));

    if (existsSync(parent) && readdirSync(parent).length === 0) {
      rmSync(parent, { recursive: true, force: true });
    }
  }
}
