import type { Config } from '../config';
import { findHostName } from '../platform/http/find-host-name';
import {
  createTailnetIdentities,
  runWhois,
} from '../services/access/auth/create-tailnet-identities';
import { createKnownHosts } from '../services/access/auth/is-allowed-ambient-request';
import { createStatusCache } from '../services/access/auth/tailscale-status';
import type { TailscaleStatus } from '../services/access/auth/tailscale-status';
import type { CallerSources } from '../services/access/auth/types';
import type { ImpdDeps } from './impd-deps';

// both checks ask tailscaled about the node on every request, so they share one cached status
export function createTailnetAccess(
  config: Config,
  deps: Readonly<Pick<ImpdDeps, 'clock' | 'whois' | 'runCommand'>>,
  readStatus: () => Promise<TailscaleStatus>,
  hostId: string,
): CallerSources['tailnet'] {
  if (config.tailnetRules === null) {
    return null;
  }

  const now = deps.clock.now;
  const readTailscale = createStatusCache(readStatus, now);

  return {
    identities: createTailnetIdentities({
      rules: config.tailnetRules,
      whois: deps.whois ?? ((address) => runWhois(address, deps.runCommand)),
      readTailscale,
      now,
      hostId,
    }),
    knownHosts: createKnownHosts({
      readTailscale,
      apiHost: config.https?.apiHost ?? null,
      findHostName,
    }),
  };
}
