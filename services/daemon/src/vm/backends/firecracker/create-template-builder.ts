import { mkdirSync, renameSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { getErrorMessage } from '@impz/shared';
import { toSettledResult } from '@zgeoff/std';
import { match } from 'ts-pattern';
import type { VmTemplates } from '../../../core/drivers/vm/types';
import type { SlotAddress } from '../../../host-net/net/derive-slot-address';
import type { CommandRunner } from '../../../platform/process/command-runner';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import { writeToDisk } from '../../../platform/process/write-file-durably';
import type { HostIdentity } from '../../sleep/vm-identity';
import { buildTemplatePlaceholderPath } from '../../storage/build-imp-paths';
import { BUILD_JAIL_ID } from '../../storage/constants';
import { buildVmPaths } from '../../storage/vm-paths';
import { buildTemplateBootArgs } from './build-template-boot-args';
import type { CpuCgroups } from './cpu-cgroups';
import type { HugePages } from './firecracker-client';
import { setupTemplateNetwork } from './setup-template-network';
import type { TemplateNetworkDeps } from './setup-template-network';
import type { VmRunner } from './vm-runner';

const TEMPLATE_ADDRESS: SlotAddress = {
  slot: -1,
  tap: 'imp-tpl',
  hostIp: '169.254.255.253',
  guestIp: '169.254.255.254',
  prefixLength: 30,
  netmask: '255.255.255.252',
  guestMac: '06:00:a9:fe:ff:fe',
  hostMac: '06:01:a9:fe:ff:fd',
  guestIp6: null,
  tailnetPort: 0,
};

const BUILD_CPU = { limit: null, weight: 100 };
const DIG_LIMIT_MS = 120_000;

export interface TemplateBuilderDeps extends TemplateNetworkDeps {
  readonly dataDir: string;
  readonly identity: Pick<HostIdentity, 'arch' | 'systemDrivePath'>;
  readonly firecrackerBin: string;
  readonly kernelPath: string;
  readonly minGuestUptimeMs: number;
  readonly createTemplateVm: VmRunner['createTemplateVm'];
  readonly cgroups: Pick<CpuCgroups, 'setup' | 'remove'>;
  readonly run: CommandRunner;
}

export function createTemplateBuilder(deps: Readonly<TemplateBuilderDeps>): VmTemplates['build'] {
  // A Firecracker snapshot records its drive paths, so every template shares this one.
  const placeholderPath = buildTemplatePlaceholderPath(deps.dataDir);

  return async (plan) => {
    const workDir = dirname(plan.folder);
    const paths = buildVmPaths(workDir);
    const memFile = join(plan.folder, 'mem');

    const hugePages = match(plan.pages)
      .returnType<HugePages>()
      .with('host', () => 'None')
      .with('huge', () => '2M')
      .with('transparent', () => 'Transparent')
      .exhaustive();

    mkdirSync(paths.runDir, { recursive: true });
    writePlaceholder(placeholderPath, workDir);

    const network = await setupTemplateNetwork(deps, TEMPLATE_ADDRESS);

    try {
      const cgroup = deps.cgroups.setup(BUILD_JAIL_ID, BUILD_CPU, plan.memoryMib);

      if (cgroup === null && deps.jail !== null) {
        throw new Error('a jailed template build needs its own cgroup, and it has none');
      }

      await deps.createTemplateVm({
        vmId: plan.vmID,
        firecrackerBin: deps.firecrackerBin,
        kernelPath: deps.kernelPath,
        systemDrivePath: deps.identity.systemDrivePath,
        bootArgs: buildTemplateBootArgs(deps.identity.arch),
        vcpus: plan.vcpus,
        memoryMib: plan.memoryMib,
        hugePages,
        workDir,
        paths,
        placeholderPath,
        tap: network.tap,
        netns: network.netns,
        guestMac: TEMPLATE_ADDRESS.guestMac,
        jailId: BUILD_JAIL_ID,
        jail: deps.jail,
        cgroup,
        minGuestUptimeMs: deps.minGuestUptimeMs,
        snapshotDir: plan.folder,
        vmstate: join(plan.folder, 'vmstate'),
        memFile,
      });
    } finally {
      // A throw from finally would replace the build's own error, so these are only logged.
      await network.remove();

      const removed = await toSettledResult(deps.cgroups.remove(BUILD_JAIL_ID));

      if (removed.status === 'rejected') {
        getImpdLogger('cgroup').warning('cgroup {id}: {error}', {
          id: BUILD_JAIL_ID,
          error: getErrorMessage(removed.reason),
        });
      }
    }

    // Digging holes in the mem file is safe only before any VM maps it. The memory is good without
    // them, so a failure only costs disk.
    await deps.run(['fallocate', '--dig-holes', memFile], {
      signal: AbortSignal.timeout(DIG_LIMIT_MS),
    });
  };
}

const PLACEHOLDER_BYTES = 1024 * 1024;

// Leaves a whole placeholder alone. An empty one is what a crash left between its creation and its
// sizing.
function writePlaceholder(path: string, workDir: string): void {
  const found = statSync(path, { throwIfNoEntry: false });

  if (found !== undefined && found.size > 0) {
    return;
  }

  const staged = join(workDir, 'placeholder.new');

  writeFileSync(staged, '');
  truncateSync(staged, PLACEHOLDER_BYTES);
  writeToDisk([staged]);
  renameSync(staged, path);
  writeToDisk([dirname(path)]);
}
