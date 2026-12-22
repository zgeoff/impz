// The lines docker 28 ends a failed push with when ghcr.io refuses the credential, or the local image
// is not there. "unauthorized: authentication required" stays out: a new push can get past it.
const refusedPattern =
  /^(?:denied|unauthorized: unauthenticated|tag does not exist|An image does not exist locally with the tag): /mu;

export function isPushRefused(stderr: string): boolean {
  return refusedPattern.test(stderr);
}
