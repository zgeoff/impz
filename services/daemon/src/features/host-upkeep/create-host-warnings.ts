import type { SystemInfo } from '@impz/api';
import type { HostFacts, HostUpkeepDeps } from './types';

type HostWarning = NonNullable<SystemInfo['warnings']>[number];

interface HostWarningDeps extends Pick<HostUpkeepDeps, 'parts' | 'listParked'> {
  readonly facts: Pick<HostFacts, 'readDiskStatus'>;
}

interface WarningView {
  readonly isHostReader: boolean;
  readonly isDiskLow: boolean;
}

const DISK_LOW = {
  code: 'DISK_LOW',
  message:
    'DISK_LOW: little disk space is left; run `impz system gc`, or remove checkpoints and images',
} as const satisfies HostWarning;

export function createHostWarnings(deps: HostWarningDeps) {
  const found = { isDiskLow: false };

  const listOwn = (view: WarningView): readonly HostWarning[] => {
    const parked = deps.listParked();

    return [
      ...(parked.length === 0 ? [] : [buildParkedWarning(parked, view.isHostReader)]),
      ...(view.isDiskLow ? [DISK_LOW] : []),
    ];
  };

  return {
    // for anyone who reaches /health, so with no operation in it
    listWarnings: () => listOwn({ isHostReader: false, isDiskLow: found.isDiskLow }),

    listInfoWarnings: (view: WarningView): readonly HostWarning[] => [
      ...listOwn(view),
      ...deps.parts.flatMap((part) => part.listWarnings?.() ?? []),
    ],

    runCheck: async (): Promise<void> => {
      const disk = await deps.facts.readDiskStatus();

      found.isDiskLow = disk.isLow;
    },
  };
}

function buildParkedWarning(
  parked: ReturnType<HostUpkeepDeps['listParked']>,
  isHostReader: boolean,
): HostWarning {
  const count = parked.length;
  const subject = count === 1 ? '1 operation is' : `${String(count)} operations are`;

  return {
    code: 'WORK_PARKED',
    message: `WORK_PARKED: ${subject} parked; \`impz operations list\` says why; remove the imp, or install a release that knows the work`,
    ...(isHostReader && { operations: parked.map((entry) => entry.id) }),
  };
}
