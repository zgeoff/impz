import type { Config } from '../config';
import { createLinuxHostDriver } from '../drivers/host/create-linux-host-driver';
import { createCpuCgroups } from '../vm/backends/firecracker/cpu-cgroups';
import type { CpuCgroups } from '../vm/backends/firecracker/cpu-cgroups';
import { createGroupIndex } from '../vm/backends/firecracker/create-group-index';
import type { HostResources } from '../vm/host/host-resources';
import type { ImpdDeps } from './impd-deps';

export interface ImpdHost {
  readonly host: HostResources;
  readonly groups: ReturnType<typeof createGroupIndex>;
  readonly cgroups: CpuCgroups;
}

// impd runs on Linux alone, so the host readings are the Linux adapter's. A test replaces any of
// them through the deps.
export function createImpdHost(config: Config, deps: Pick<ImpdDeps, 'cgroups' | 'host'>): ImpdHost {
  const cgroups = deps.cgroups ?? createCpuCgroups({ root: '/sys/fs/cgroup' });
  const groups = createGroupIndex(config.dataDir);

  const linux = createLinuxHostDriver({
    groups,
    dataDir: config.dataDir,
    cgroups,
    ksmHeadroomPercent: config.ksm?.headroomPercent ?? null,
  });

  return {
    host: {
      ...linux.resources,
      ...(deps.host?.readCpuTicks === undefined && { readUsage: linux.readSample }),
      ...deps.host,
    },
    cgroups,
    groups,
  };
}
