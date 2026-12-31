import type { Config } from '../config';
import { createVmDriver } from '../drivers/vm/create-vm-driver';
import { TEMPLATE_BUILD_UID } from '../platform/db/list-imps';
import { createTemplateBuilder } from '../vm/backends/firecracker/create-template-builder';
import type { TemplateBuilderDeps } from '../vm/backends/firecracker/create-template-builder';
import type { VmRuntimeDeps } from '../vm/runtime/create-vm-runtime';
import type { createImpdNetwork } from './create-impd-network';

interface DriverParts extends Pick<
  TemplateBuilderDeps,
  'cgroups' | 'createTemplateVm' | 'identity' | 'run'
> {
  readonly network: Pick<ReturnType<typeof createImpdNetwork>, 'netns' | 'taps'>;
}

export function wireVmDriver(
  config: Config,
  parts: Readonly<DriverParts>,
): VmRuntimeDeps['createDriver'] {
  const { network, ...rest } = parts;

  const buildTemplate = createTemplateBuilder({
    ...rest,
    dataDir: config.dataDir,
    firecrackerBin: config.firecrackerBin,
    kernelPath: config.kernelPath,
    minGuestUptimeMs: config.sleepMinGuestUptimeMs,
    taps: network.taps,
    netns:
      config.guestNetns === null
        ? null
        : { devices: network.netns, instance: config.guestNetns.instance },
    jail: config.jailerBin === null ? null : { uid: TEMPLATE_BUILD_UID, gid: TEMPLATE_BUILD_UID },
  });

  return (deps) => createVmDriver(deps, buildTemplate);
}
