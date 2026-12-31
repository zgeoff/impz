import { createStartHooks } from '../core/life/hooks/create-start-hooks';
import type { StartHookCalls, StartPart } from '../core/life/hooks/types';
import { buildNetworkStartParts } from './build-network-start-parts';
import type { ImpdDeps } from './impd-deps';

// The network comes first, so each part after it is asked about a guest whose traffic is ruled.
export function createImpdStartHooks(
  deps: Pick<ImpdDeps, 'db' | 'clock'>,
  parts: readonly StartPart[],
  network: Omit<Parameters<typeof buildNetworkStartParts>[0], 'db'>,
): StartHookCalls {
  return createStartHooks({
    parts: [...buildNetworkStartParts({ ...network, db: deps.db }), ...parts],
    startTimer: deps.clock.schedule,
  });
}
