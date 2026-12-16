import { existsSync } from 'node:fs';
import type { SnapshotIdentity } from '../../sleep/snapshot-meta';
import { toMemoryIdentity } from '../../sleep/to-memory-identity';
import type { HostIdentity } from '../../sleep/vm-identity';
import { findIncompatibility } from './find-incompatibility';
import { formatUnusableMemory } from './format-unusable-memory';
import { toHostMemoryIdentity } from './to-host-memory-identity';

// Why a guest cannot restore from this memory here, or null when it can. A caller that is about to
// put the drive in place passes the check that answers for it.
export function readColdBootReason(
  meta: Readonly<SnapshotIdentity>,
  host: Readonly<HostIdentity>,
  isDrivePresent: (path: string) => boolean = existsSync,
): string | null {
  const found = findIncompatibility(
    toMemoryIdentity(meta),
    toHostMemoryIdentity(host),
    isDrivePresent,
  );

  return found === null ? null : formatUnusableMemory(found);
}
