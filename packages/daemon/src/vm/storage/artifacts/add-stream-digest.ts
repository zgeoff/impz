import { toCanonicalJson } from '@impz/durable';
import invariant from 'tiny-invariant';
import { parsePartDigests } from './parse-part-digests';

interface StreamDigest {
  readonly digest: string;
  readonly sizeBytes: number;
}

// The text of a `part_digests` column with the `zfs-stream` entry of a move-disk artifact beside
// the digests of its files.
export function addStreamDigest(text: string, stream: Readonly<StreamDigest>): string {
  const stored = parsePartDigests(text, []);

  invariant(stored !== null, 'the part digests to add a stream to are stored');

  return toCanonicalJson({
    configDigest: stored.configDigest,
    parts: {
      ...stored.parts,
      'zfs-stream': { digest: stream.digest, sizeBytes: stream.sizeBytes },
    },
  });
}
