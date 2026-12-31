import type { SystemInfo } from '@impz/api';
import type { HostFacts, HostUpkeepDeps } from './types';

type HostWarning = NonNullable<SystemInfo['warnings']>[number];

interface HostWarningDeps extends Pick<HostUpkeepDeps, 'parts' | 'listParked'> {
  readonly facts: Pick<HostFacts, 'readDiskStatus'>;
}

const DISK_LOW = {
  code: 'DISK_LOW',
  message:
    'DISK_LOW: little disk space is left; run `impz system gc`, or remove checkpoints and images',
} as const satisfies HostWarning;

export function createHostWarnings(deps: HostWarningDeps) {
  const found = { isDiskLow: false };

  const listOwn = (): readonly HostWarning[] => {
    const parked = deps.listParked().map((entry) => entry.id);

    return [
      ...(parked.length === 0 ? [] : [buildParkedWarning(parked)]),
      ...(found.isDiskLow ? [DISK_LOW] : []),
    ];
  };

  // for anyone who reaches /health, so with no operation in it
  const listWarnings = () =>
    listOwn().map((warning) => ({ code: warning.code, message: warning.message }));

  return {
    listWarnings,

    listCallerWarnings: (isHostManager: boolean): readonly HostWarning[] => [
      ...(isHostManager ? listOwn() : listWarnings()),
      ...deps.parts.flatMap((part) => part.listWarnings?.() ?? []),
    ],

    runCheck: async (): Promise<void> => {
      const disk = await deps.facts.readDiskStatus();

      found.isDiskLow = disk.isLow;
    },
  };
}

function buildParkedWarning(operations: readonly string[]): HostWarning {
  const count = operations.length;
  const subject = count === 1 ? '1 operation is' : `${String(count)} operations are`;

  return {
    code: 'WORK_PARKED',
    message: `WORK_PARKED: ${subject} parked; \`impz operations list\` says why, and removing the imp ends its work`,
    operations,
  };
}
