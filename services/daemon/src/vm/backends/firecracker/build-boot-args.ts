import type { BootConfig } from '../../../core/drivers/vm/types';
import { ONLINE_MOVABLE_ARG, getRegionMib } from './resolve-max-memory-mib';
import { pickBaseBootArgs } from './setup-vm';

export function buildBootArgs(plan: Readonly<BootConfig>): string {
  return [
    ...pickBaseBootArgs(plan.arch),
    `imp.id=${plan.impId}`,
    `imp.hostname=${plan.hostname}`,
    `imp.ip=${plan.link.ip}`,
    `imp.gw=${plan.link.gateway}`,
    ...(plan.link.ip6 === null || plan.link.gateway6 === null
      ? []
      : [`imp.ip6=${plan.link.ip6}`, `imp.gw6=${plan.link.gateway6}`]),
    `imp.dns=${plan.dns.join(',')}`,
    ...(plan.isIdentityReset ? ['imp.reset_identity=1'] : []),
    ...(getRegionMib(plan.memoryMib, plan.maxMemoryMib) > 0 ? [ONLINE_MOVABLE_ARG] : []),
  ].join(' ');
}
