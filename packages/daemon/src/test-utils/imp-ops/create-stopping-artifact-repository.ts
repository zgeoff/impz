import type { ArtifactRepository } from '../../imp-ops/artifact-sets/types';

// A repository that stops the host's process at its call of the named method once `after` calls
// have passed, as a kill would. `stop` never settles.
export function createStoppingArtifactRepository(
  repository: ArtifactRepository,
  method: 'putBlob' | 'putIndex' | 'openBlob',
  stop: () => Promise<never>,
  after = 0,
): ArtifactRepository {
  let calls = 0;

  const isStopped = (name: string): boolean => {
    if (name !== method) {
      return false;
    }

    calls += 1;

    return calls > after;
  };

  return {
    ...repository,
    putBlob: (blob, body) => (isStopped('putBlob') ? stop() : repository.putBlob(blob, body)),
    putIndex: (name, index) => (isStopped('putIndex') ? stop() : repository.putIndex(name, index)),
    openBlob: (blob) => (isStopped('openBlob') ? stop() : repository.openBlob(blob)),
  };
}
