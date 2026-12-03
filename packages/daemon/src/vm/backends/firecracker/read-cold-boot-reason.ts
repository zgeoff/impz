import { existsSync } from 'node:fs';
import type { SnapshotIdentity } from '../../sleep/snapshot-meta';
import { toMemoryIdentity } from '../../sleep/to-memory-identity';
import type { HostIdentity } from '../../sleep/vm-identity';
import { findIncompatibility } from './find-incompatibility';
import { formatUnusableMemory } from './format-unusable-memory';
import { toHostMemoryIdentity } from './to-host-memory-identity';

export function readColdBootReason(
  meta: Readonly<SnapshotIdentity>,
  host: Readonly<HostIdentity>,
): string | null {
  const found = findIncompatibility(toMemoryIdentity(meta), toHostMemoryIdentity(host), existsSync);

  return found === null ? null : formatUnusableMemory(found);
}
