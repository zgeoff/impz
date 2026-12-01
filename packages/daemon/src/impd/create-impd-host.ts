import type { Config } from '../config';
import { createLinuxHostResources } from '../vm/host/create-linux-host-resources';
import type { HostResources } from '../vm/host/host-resources';
import { createCpuCgroups } from '../vm/vmm/cpu-cgroups';
import type { CpuCgroups } from '../vm/vmm/cpu-cgroups';
import { createGroupIndex } from '../vm/vmm/create-group-index';
import type { GroupIndex } from '../vm/vmm/create-group-index';
import type { ImpdDeps } from './impd-deps';

export interface ImpdHost {
  readonly host: HostResources;
  readonly cgroups: CpuCgroups;

  // the group records of this host's VMs, which the VM runner writes and the host readers read
  readonly groups: GroupIndex;
}

// impd runs on Linux alone, so the host readings are the Linux adapter's. A test replaces any of
// them through the deps.
export function createImpdHost(config: Config, deps: Pick<ImpdDeps, 'cgroups' | 'host'>): ImpdHost {
  const cgroups = deps.cgroups ?? createCpuCgroups({ root: '/sys/fs/cgroup' });
  const groups = createGroupIndex(config.dataDir);

  const linux = createLinuxHostResources({
    groups,
    cgroups,
    ksmHeadroomPercent: config.ksm?.headroomPercent ?? null,
  });

  return { host: { ...linux, ...deps.host }, cgroups, groups };
}
