// The lines docker 28 ends a failed push with when the registry refuses the credential, or the local
// image is not there.
const refusedPattern =
  /^(?:denied|unauthorized|tag does not exist|An image does not exist locally with the tag): /mu;

export function isPushRefused(stderr: string): boolean {
  return refusedPattern.test(stderr);
}
