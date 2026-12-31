import type { Config } from '../config';
import { TEMPLATES_OFF_REASON } from '../core/life/start/templates-off-reason';
import { createBootTemplates } from '../core/life/templates/boot-templates';
import type { BootTemplateDeps, BootTemplates } from '../core/life/templates/boot-templates';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import { buildTemplateKey } from '../vm/backends/firecracker/build-template-key';
import { TEMPLATE_WORK } from '../vm/backends/firecracker/list-template-work';
import { createMemoryLock } from '../vm/host/create-memory-lock';
import type { VmRuntime } from '../vm/runtime/vm-runtime';
import { BUILD_JAIL_ID } from '../vm/storage/constants';
import type { ImpdDeps } from './impd-deps';

interface TemplateParts extends Pick<
  BootTemplateDeps,
  'admission' | 'artifacts' | 'cgroups' | 'diskBudget' | 'identity'
> {
  readonly vms: Pick<VmRuntime, 'probeBuildGone' | 'removeJail' | 'templates'>;
}

export function wireBootTemplates(
  config: Config,
  deps: Readonly<Pick<ImpdDeps, 'clock' | 'db' | 'storage'>>,
  parts: Readonly<TemplateParts>,
): BootTemplates | null {
  const { vms, ...rest } = parts;

  if (!config.bootTemplates || vms.templates === null) {
    return null;
  }

  // a restore takes a `claiming` lease, which only the namespace driver can close
  if (config.guestNetns === null) {
    getImpdLogger('imps').info(TEMPLATES_OFF_REASON);

    return null;
  }

  return createBootTemplates({
    ...rest,
    db: deps.db,
    storage: deps.storage,
    now: deps.clock.now,
    dataDir: config.dataDir,
    bootReservePercent: config.bootReservePercent,
    ramBudgetMib: config.ramBudgetMib,
    buildKey: buildTemplateKey,
    work: TEMPLATE_WORK,
    buildVm: vms.templates.build,
    probeBuildGone: vms.probeBuildGone,
    removeBuildJail: () => vms.removeJail(BUILD_JAIL_ID),
    lockMemory: createMemoryLock,
  });
}
