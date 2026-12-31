import { toCanonicalJson } from '@impz/durable';
import invariant from 'tiny-invariant';
import type { PartName } from '../../../vm/storage/types';
import type { PartHash } from './types';

// The text of the `part_digests` column: each part's `sha256:` digest and size, by part name, and
// the digest of the artifact's config document, so a read of the artifact hashes nothing.
export function buildPartDigests(
  parts: readonly PartName[],
  hashes: readonly Readonly<PartHash>[],
  configDigest: string,
): string {
  const digests = parts.map((part, index) => {
    const hash = hashes[index];

    invariant(hash !== undefined, `the hash of part ${part} is missing`);

    return [part, { digest: `sha256:${hash.sha256}`, sizeBytes: hash.sizeBytes }] as const;
  });

  return toCanonicalJson({ configDigest, parts: Object.fromEntries(digests) });
}
