import { existsSync } from 'node:fs';
import { findIncompatibility, toHostMemoryIdentity } from '../../../vm/runtime';
import type { HostIdentity } from '../../../vm/sleep/vm-identity';
import { formatUnusableMemory } from '../load/format-unusable-memory';
import type { SnapshotIdentity } from '../saved-memory/snapshot-meta';
import { toMemoryIdentity } from '../saved-memory/to-memory-identity';

// Why a guest cannot restore from this memory here, or null when it can.
export function readColdBootReason(
  meta: Readonly<SnapshotIdentity>,
  host: Readonly<HostIdentity>,
): string | null {
  const found = findIncompatibility(toMemoryIdentity(meta), toHostMemoryIdentity(host), existsSync);

  return found === null ? null : formatUnusableMemory(found);
}
