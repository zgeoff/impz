import { toCanonicalJson } from '@impz/durable';
import invariant from 'tiny-invariant';
import type { PartHash, PartName } from './types';

// The text of the `part_digests` column: each part's `sha256:` digest and size, by part name.
export function buildPartDigests(
  parts: readonly PartName[],
  hashes: readonly Readonly<PartHash>[],
): string {
  const digests = parts.map((part, index) => {
    const hash = hashes[index];

    invariant(hash !== undefined, `the hash of part ${part} is missing`);

    return [part, { digest: `sha256:${hash.sha256}`, sizeBytes: hash.sizeBytes }] as const;
  });

  return toCanonicalJson(Object.fromEntries(digests));
}
