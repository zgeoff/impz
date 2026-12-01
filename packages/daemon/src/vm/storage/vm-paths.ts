import { join } from 'node:path';
import type { ImpPaths } from './build-imp-paths';

// What only the code in vm/ knows about where a VM keeps its sockets and files. Code outside vm/
// reaches a VM through VmRuntime, and its guest agent through dialAgent.
export interface VmPaths {
  readonly runDir: string;
  readonly apiSocket: string;
  readonly vsockSocket: string;
  readonly logFile: string;
  readonly pidFile: string;
  readonly uffdSocket: string;
  readonly uffdPidFile: string;
  readonly uffdStatsFile: string;
  readonly uffdTouchedFile: string;

  // the group record of the imp's VM; the temporary file it is written through sits beside the run
  // directory, which a jailed VM can write to
  readonly groupFile: string;
  readonly groupTempFile: string;
}

export type ImpVmPaths = ImpPaths & VmPaths;

// A 2 MiB guest's page handler listens, records its pid and counts its faults
// and marks the blocks it serves in the run directory, beside its VM's sockets.
export const UFFD_RUN_FILES = {
  socket: 'uffd.sock',
  pidFile: 'uffd.pid',
  statsFile: 'uffd.stats',
  touchedFile: 'uffd.touched',
} as const;

export const GROUP_RUN_FILE = 'group.json';

export function buildVmPaths(directory: string): VmPaths {
  const runDir = join(directory, 'run');

  return {
    runDir,
    apiSocket: join(runDir, 'api.sock'),
    vsockSocket: join(runDir, 'vsock.sock'),
    logFile: join(runDir, 'firecracker.log'),
    pidFile: join(runDir, 'pid'),
    uffdSocket: join(runDir, UFFD_RUN_FILES.socket),
    uffdPidFile: join(runDir, UFFD_RUN_FILES.pidFile),
    uffdStatsFile: join(runDir, UFFD_RUN_FILES.statsFile),
    uffdTouchedFile: join(runDir, UFFD_RUN_FILES.touchedFile),
    groupFile: join(runDir, GROUP_RUN_FILE),
    groupTempFile: join(directory, `${GROUP_RUN_FILE}.new`),
  };
}

export function buildImpVmPaths(paths: ImpPaths): ImpVmPaths {
  return { ...paths, ...buildVmPaths(paths.directory) };
}
