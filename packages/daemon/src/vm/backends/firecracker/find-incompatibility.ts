import type { IncompatiblePart, MemoryIdentity, UnusableMemory } from '../../imps-contract/types';

// The guest kernel never counts, because the memory holds it. The system drive counts only once
// the drive at its path is gone, because the wake reopens that drive.
export function findIncompatibility(
  memory: Readonly<MemoryIdentity>,
  host: Readonly<MemoryIdentity>,
  isDrivePresent: (path: string) => boolean,
): UnusableMemory | null {
  const same = [
    'vmm',
    'arch',
    'vmmVersion',
    'formatVersion',
    'hostBuild',
    'cpuTemplate',
  ] as const satisfies readonly (keyof MemoryIdentity)[];

  for (const part of same) {
    if (memory[part] !== host[part]) {
      return buildIncompatible(part, memory[part], host[part]);
    }
  }

  if (memory.systemDrivePath === null) {
    return buildIncompatible('systemDrivePath', '', host.systemDrivePath ?? '');
  }

  // a CPU that the metadata never recorded counts as unchanged
  if (memory.cpu.model !== null && memory.cpu.model !== host.cpu.model) {
    return buildIncompatible('cpuModel', memory.cpu.model, host.cpu.model ?? '');
  }

  if (memory.cpu.flags !== null && memory.cpu.flags !== host.cpu.flags) {
    return buildIncompatible('cpuFlags', memory.cpu.flags, host.cpu.flags ?? '');
  }

  // A guest woken with an address in another prefix would keep sending from it.
  if (memory.ipv6Prefix !== null && memory.ipv6Prefix !== host.ipv6Prefix) {
    return buildIncompatible('ipv6Prefix', memory.ipv6Prefix, host.ipv6Prefix ?? 'off');
  }

  if (!isDrivePresent(memory.systemDrivePath)) {
    return buildIncompatible('systemDrive', memory.systemDrive, host.systemDrive);
  }

  return null;
}

function buildIncompatible(
  part: IncompatiblePart,
  was: string,
  now: string,
): Extract<UnusableMemory, { code: 'incompatible' }> {
  return { code: 'incompatible', part, was, now };
}
