import type { UnusableMemory } from '../../../core/drivers/vm/types';

const LEGACY_NAMES = {
  vmmVersion: 'firecrackerVersion',
  formatVersion: 'snapshotVersion',
  hostBuild: 'hostKernel',
} as const;

const DRIVE_HASH_SHOWN = 12;

// The sentence that an imp's status gives for a memory its host cannot load.
export function formatUnusableMemory(memory: Readonly<UnusableMemory>): string {
  if (memory.code !== 'incompatible') {
    return memory.code === 'none' ? 'no snapshot it can load' : memory.detail;
  }

  const change = `(${memory.was} → ${memory.now})`;

  if (
    memory.part === 'vmmVersion' ||
    memory.part === 'formatVersion' ||
    memory.part === 'hostBuild'
  ) {
    return `${LEGACY_NAMES[memory.part]} changed ${change}`;
  }

  if (memory.part === 'arch') {
    return `the guest architecture changed ${change}`;
  }

  if (memory.part === 'systemDrivePath') {
    return 'the snapshot is from an older impd';
  }

  if (memory.part === 'cpu') {
    return `the CPU changed ${change}`;
  }

  if (memory.part === 'ipv6Prefix') {
    return `the IPv6 prefix changed ${change}`;
  }

  if (memory.part === 'subnet') {
    return `IMP_SUBNET changed ${change}`;
  }

  if (memory.part === 'systemDrive') {
    return `its agent drive ${memory.was.slice(0, DRIVE_HASH_SHOWN)} is gone`;
  }

  return `${memory.part} changed ${change}`;
}
