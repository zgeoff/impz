import { createStartHooks } from '../core/life/hooks/create-start-hooks';
import type { StartHookCalls, StartPart } from '../core/life/hooks/types';
import { buildNetworkStartParts } from './build-network-start-parts';
import type { ImpdDeps } from './impd-deps';

type NetworkStartDeps = Parameters<typeof buildNetworkStartParts>[0];

// The network comes first, so each part after it is asked about a guest whose traffic is ruled.
export function createImpdStartHooks(
  deps: Pick<ImpdDeps, 'db' | 'clock'>,
  parts: readonly StartPart[],
  firewall: Pick<NetworkStartDeps, 'egress' | 'broker'>,
  links: Pick<NetworkStartDeps, 'proxyHolder'> & {
    readonly readImps: () => Pick<NetworkStartDeps, 'dialImp'>;
  },
): StartHookCalls {
  const networkParts = buildNetworkStartParts({
    db: deps.db,
    egress: firewall.egress,
    broker: firewall.broker,
    proxyHolder: links.proxyHolder,
    dialImp: (imp) => links.readImps().dialImp(imp),
  });

  return createStartHooks({
    parts: [...networkParts, ...parts],
    startTimer: deps.clock.schedule,
  });
}
