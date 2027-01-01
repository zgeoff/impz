import { join } from 'node:path';
import type { Config } from '../config';
import type { Ipv6Plan } from '../core/drivers/network/types';
import { createNftRunner } from '../drivers/enforcement/create-nft-writer';
import {
  checkHostRules6,
  readOrCreateUlaPrefix,
  resolveIpv6Plan,
} from '../drivers/network/resolve-ipv6-plan';
import { readIpv6DefaultRoute } from '../services/network-policy/read-uplinks';
import type { ImpdDeps } from './impd-deps';

// The IPv6 addresses of the guests, or null for a host without them. The core gives an imp its
// address from this plan, so impd reads it before the core is made.
export function resolveImpdIpv6(
  config: Pick<Config, 'ipv6' | 'dataDir'>,
  deps: Readonly<Pick<ImpdDeps, 'egress' | 'resolveIpv6' | 'runCommand' | 'spawn'>>,
): Promise<Ipv6Plan | null> {
  if (deps.resolveIpv6 !== undefined) {
    return deps.resolveIpv6();
  }

  return resolveIpv6Plan(config.ipv6, {
    readDefaultRoute: () => readIpv6DefaultRoute(deps.runCommand),
    readUlaPrefix: () => readOrCreateUlaPrefix(join(config.dataDir, 'net', 'ipv6-ula')),
    checkHostRules: () => checkHostRules6(deps.runCommand),
    runNft: deps.egress?.runNft ?? createNftRunner(deps.spawn),
  });
}
