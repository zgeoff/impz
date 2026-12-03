import { existsSync, readdirSync } from 'node:fs';
import { buildArtifactsDir } from '../../vm/storage/build-imp-paths';

// The folder of each artifact that the XFS backend holds under the data directory, staged ones
// included, sorted. A host that never stored one has no folder.
export function readStoredArtifactKeys(dataDir: string): string[] {
  const directory = buildArtifactsDir(dataDir);

  return existsSync(directory) ? readdirSync(directory).toSorted() : [];
}
