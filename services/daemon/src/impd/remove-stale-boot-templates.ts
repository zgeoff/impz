import type { BootTemplates } from '../core/life/templates/boot-templates';
import { createTemplateBuildRecovery } from '../core/life/templates/create-template-build-recovery';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import type { CpuCgroups } from '../vm/backends/firecracker/cpu-cgroups';
import { TEMPLATE_WORK } from '../vm/backends/firecracker/list-template-work';
import type { VmRuntime } from '../vm/runtime/vm-runtime';
import { BUILD_JAIL_ID } from '../vm/storage/constants';

interface TemplateServices {
  readonly imps: { readonly bootTemplates: Pick<BootTemplates, 'removeStale'> | null };
  readonly vms: Pick<VmRuntime, 'templates' | 'probeBuildGone' | 'removeJail'>;
  readonly governor: Parameters<typeof createTemplateBuildRecovery>[0]['admission'];
}

export async function removeStaleBootTemplates(
  dataDir: string,
  governed: TemplateServices,
  cgroups: CpuCgroups,
): Promise<void> {
  const templates = governed.imps.bootTemplates;
  const vms = governed.vms;

  if (templates !== null) {
    for (const key of await templates.removeStale()) {
      getImpdLogger('boot').info('removed boot template {key}: this host boots something else', {
        key: key.slice(0, 12),
      });
    }
  } else if (vms.templates !== null) {
    const recovery = createTemplateBuildRecovery({
      dataDir,
      cgroups,
      work: TEMPLATE_WORK,
      admission: governed.governor,
      probeBuildGone: vms.probeBuildGone,
      removeBuildJail: () => vms.removeJail(BUILD_JAIL_ID),
    });

    await recovery.removeStale();
  }
}
