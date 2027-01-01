import { getRegionMib } from '../../../core/drivers/vm/get-region-mib';
import type { BootConfig } from '../../../core/drivers/vm/types';
import { pickBaseBootArgs } from './setup-vm';

// The kernel onlines hot-plugged memory as movable with this argument, so an unplug can migrate
// pages away.
const ONLINE_MOVABLE_ARG = 'memhp_default_state=online_movable';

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
