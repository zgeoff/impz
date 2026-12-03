import type { Config } from '../config';
import { createCpuCgroups } from '../vm/backends/firecracker/cpu-cgroups';
import type { CpuCgroups } from '../vm/backends/firecracker/cpu-cgroups';
import { createLinuxHostResources } from '../vm/host/create-linux-host-resources';
import type { HostResources } from '../vm/host/host-resources';
import type { ImpdDeps } from './impd-deps';

export interface ImpdHost {
  readonly host: HostResources;
  readonly cgroups: CpuCgroups;
}

// impd runs on Linux alone, so the host readings are the Linux adapter's. A test replaces any of
// them through the deps.
export function createImpdHost(config: Config, deps: Pick<ImpdDeps, 'cgroups' | 'host'>): ImpdHost {
  const cgroups = deps.cgroups ?? createCpuCgroups({ root: '/sys/fs/cgroup' });

  const linux = createLinuxHostResources({
    dataDir: config.dataDir,
    cgroups,
    ksmHeadroomPercent: config.ksm?.headroomPercent ?? null,
  });

  return { host: { ...linux, ...deps.host }, cgroups };
}
