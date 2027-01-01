import { EGRESS_MODE_TRAITS } from '@impz/api';
import type { EgressMode } from '@impz/api';
import { isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import { isTunnelAllowed } from './build-allow-rules';
import type { ReachPolicy } from './create-reach-policy';
import { checkUplinkRoute, resolveTunnelTarget } from './resolve-tunnel-target';

interface TunnelRulesDeps {
  readonly reach: ReachPolicy;
  readonly readRouteDevice: (address: string) => Promise<string>;
}

// what a plain tunnel from a guest may reach: the names its imp's policy allows, at an address that
// the host lets that policy reach
export function createTunnelRules(deps: TunnelRulesDeps) {
  const reach = deps.reach;

  return {
    isTunnelAllowed,
    resolveTunnelTarget: async (host: string, mode: EgressMode): Promise<string | Refused> => {
      const isPublic = EGRESS_MODE_TRAITS[mode].isPublic;

      const hostReach = await reach.readCached(isPublic);

      const address = await resolveTunnelTarget(host, {
        isRefused: (target) => hostReach.isRefused(target, isPublic),
        hasIPv6: reach.hasIPv6,
      });

      if (isRefused(address) || !isPublic) {
        return address;
      }

      const refused = await checkUplinkRoute(
        host,
        address,
        hostReach.uplinks,
        deps.readRouteDevice,
      );

      return refused ?? address;
    },
  };
}
