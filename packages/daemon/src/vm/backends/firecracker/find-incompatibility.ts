import type { MemoryIdentity, UnusableMemory } from '../../imps-contract/types';

// The guest kernel never counts, because the memory holds it. The system drive counts only once
// the drive at its path is gone, because the wake reopens that drive.
export function findIncompatibility(
  memory: Readonly<MemoryIdentity>,
  host: Readonly<MemoryIdentity>,
  isDrivePresent: (path: string) => boolean,
): UnusableMemory | null {
  const same: readonly (keyof MemoryIdentity)[] = [
    'vmm',
    'arch',
    'vmmVersion',
    'formatVersion',
    'hostBuild',
    'cpuTemplate',
  ];

  for (const part of same) {
    if (memory[part] !== host[part]) {
      return buildIncompatible(part, String(memory[part]), String(host[part]));
    }
  }

  if (memory.systemDrivePath === '') {
    return buildIncompatible('systemDrivePath', '', host.systemDrivePath);
  }

  const cpu = findCpuChange(memory.cpu, host.cpu);

  if (cpu !== null) {
    return cpu;
  }

  // A guest woken with an address in another prefix would keep sending from it.
  if (memory.ipv6Prefix !== '' && memory.ipv6Prefix !== host.ipv6Prefix) {
    return buildIncompatible('ipv6Prefix', memory.ipv6Prefix, host.ipv6Prefix || 'off');
  }

  if (!isDrivePresent(memory.systemDrivePath)) {
    return buildIncompatible('systemDrive', memory.systemDrive, host.systemDrive);
  }

  return null;
}

type Incompatible = Extract<UnusableMemory, { code: 'incompatible' }>;

function buildIncompatible(part: keyof MemoryIdentity, was: string, now: string): Incompatible {
  return { code: 'incompatible', part, was, now };
}

// A flags hash is long, so a reason shows its start.
const FLAGS_SHOWN = 12;

function findCpuChange(
  memory: MemoryIdentity['cpu'],
  host: MemoryIdentity['cpu'],
): Incompatible | null {
  if (memory.model !== '' && memory.model !== host.model) {
    return buildIncompatible('cpu', memory.model, host.model);
  }

  if (memory.flags !== '' && memory.flags !== host.flags) {
    return buildIncompatible(
      'cpu',
      `flags ${memory.flags.slice(0, FLAGS_SHOWN)}`,
      `flags ${host.flags.slice(0, FLAGS_SHOWN)}`,
    );
  }

  return null;
}
