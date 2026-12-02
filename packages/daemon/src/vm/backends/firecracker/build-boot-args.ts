import { GATEWAY_IP6 } from '../../../host-net/net/derive-guest-ip6';
import { ONLINE_MOVABLE_ARG, getRegionMib } from './resolve-max-memory-mib';
import { pickBaseBootArgs } from './setup-vm';
import type { BootConfig } from './types';

export function buildBootArgs(plan: Readonly<BootConfig>): string {
  return [
    ...pickBaseBootArgs(plan.arch),
    `imp.id=${plan.impId}`,
    `imp.hostname=${plan.hostname}`,
    `imp.ip=${plan.address.guestIp}/${String(plan.address.prefixLength)}`,
    `imp.gw=${plan.address.hostIp}`,
    ...(plan.address.guestIp6 === null
      ? []
      : [`imp.ip6=${plan.address.guestIp6}/128`, `imp.gw6=${GATEWAY_IP6}`]),
    `imp.dns=${plan.dns.join(',')}`,
    ...(plan.isIdentityReset ? ['imp.reset_identity=1'] : []),
    ...(getRegionMib(plan.memoryMib, plan.maxMemoryMib) > 0 ? [ONLINE_MOVABLE_ARG] : []),
  ].join(' ');
}
