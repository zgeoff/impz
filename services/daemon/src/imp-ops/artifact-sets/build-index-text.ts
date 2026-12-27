import { toCanonicalJson } from '@impz/durable';
import { OciIndexSchema } from '../../features/moves/sets/oci-index-schema';
import type { OciIndex } from '../../features/moves/sets/types';

// The index's bytes in canonical form (RFC 8785): what a repository stores, and what the set's
// digest hashes.
export function buildIndexText(index: Readonly<OciIndex>): string {
  return toCanonicalJson(OciIndexSchema.parse(index));
}
