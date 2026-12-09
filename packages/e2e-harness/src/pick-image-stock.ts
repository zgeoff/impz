export type ImageStock = 'keep' | 'build' | 'replace';

// What a host needs done to hold an image by the digest of the host it moves from. A host with no
// source to match keeps any image that has the name.
export function pickImageStock(
  have: ReadonlyMap<string, string>,
  name: string,
  sourceDigest: string | undefined,
): ImageStock {
  const digest = have.get(name);

  if (digest === undefined) {
    return 'build';
  }

  return sourceDigest === undefined || digest === sourceDigest ? 'keep' : 'replace';
}
