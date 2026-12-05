import type { Config } from '../config';
import { createStatusCache } from '../host-net/net/tailscale-status';
import type { TailscaleStatus } from '../host-net/net/tailscale-status';
import { createTailnetIdentities, runWhois } from '../identity/auth/create-tailnet-identities';
import { createKnownHosts } from '../identity/auth/is-allowed-ambient-request';
import type { AppDeps } from '../surface/create-app';
import type { ImpdDeps } from './impd-deps';

// both checks ask tailscaled about the node on every request, so they share one cached status
export function createTailnetAccess(
  config: Config,
  deps: Readonly<Pick<ImpdDeps, 'now' | 'whois'>>,
  readStatus: () => Promise<TailscaleStatus>,
  hostId: string,
): AppDeps['tailnet'] {
  if (config.tailnetRules === null) {
    return null;
  }

  const now = deps.now ?? Date.now;
  const readTailscale = createStatusCache(readStatus, now);

  return {
    identities: createTailnetIdentities({
      rules: config.tailnetRules,
      whois: deps.whois ?? runWhois,
      readTailscale,
      now,
      hostId,
    }),
    knownHosts: createKnownHosts({
      readTailscale,
      apiHost: config.https?.apiHost ?? null,
    }),
  };
}
