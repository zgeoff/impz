import { toSha256Digest } from '../../features/moves/sets/to-sha256-digest';
import type { OciIndex } from '../../features/moves/sets/types';

// The digest of an index as a repository read it, so two reads of one set compare equal only when
// they read the same index
export function toIndexDigest(index: Readonly<OciIndex>): string {
  return toSha256Digest(JSON.stringify(index));
}
