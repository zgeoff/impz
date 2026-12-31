import type { PinInspect } from './types';

export type ImageStore = 'containerd' | 'classic' | 'unknown';

// The containerd image store's ID is a manifest or index digest, which RepoDigests holds;
// the classic store's ID is the config's digest, which RepoDigests never holds.
export function readImageStore(inspect: Readonly<PinInspect>): ImageStore {
  const digests = inspect.RepoDigests ?? [];

  if (digests.length === 0) {
    return 'unknown';
  }

  return digests.some((digest) => digest.endsWith(`@${inspect.Id}`)) ? 'containerd' : 'classic';
}
