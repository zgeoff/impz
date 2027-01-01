import type { ImpAddress } from '@impz/api';
import { runChecked } from '@impz/shared/commands/run-checked';
import type { Clock } from '@zgeoff/std';
import type { Config } from '../config';
import { countSlots } from '../core/drivers/network/derive-slot-address';
import { createTailnetNames } from '../features/tailnet-names/create-tailnet-names';
import type { TailnetNamesDeps } from '../features/tailnet-names/create-tailnet-names';
import { isSlotTarget } from '../features/tailnet-names/is-slot-target';
import { readOAuthCredential } from '../features/tailnet-names/oauth-credential';
import { parseServeStatus } from '../features/tailnet-names/read-serve-ports';
import { serveTailnetSockets } from '../features/tailnet-names/serve-tailnet-sockets';
import { createServiceServe } from '../features/tailnet-names/service-serve';
import { createServicesApi } from '../features/tailnet-names/services-api';
import type { CommandRunner } from '../platform/process/command-runner';
import { waitWithin } from '../platform/process/wait-within';
import type { TailscaleStatus } from '../services/access/auth/tailscale-status';
import type { ProxyIngress } from '../services/wake-proxy/types';
import { buildImpdLog } from './build-impd-log';

interface TailnetNamesParts {
  readonly config: Pick<Config, 'tailnetNames' | 'dataDir' | 'subnet' | 'portBase'>;
  readonly hostID: string;
  readonly readTailscale: () => Promise<TailscaleStatus>;
  readonly clock: Pick<Clock, 'now' | 'schedule'>;
  readonly fetch: typeof fetch;
  readonly runCommand: CommandRunner;
}

// the part while the names are off
const NAMES_OFF: Pick<
  ReturnType<typeof createTailnetNames>,
  'name' | 'hostSection' | 'releaseName'
> & { readonly readHostInfo: () => Promise<null> } = {
  name: 'tailnet-names',
  hostSection: 'tailnetNames',
  readHostInfo: () => Promise.resolve(null),
  releaseName: () => Promise.resolve(),
};

export function assembleTailnetNames(
  core: Pick<TailnetNamesDeps, 'imps' | 'stopping'>,
  proxy: Pick<ProxyIngress, 'listen'>,
  options: TailnetNamesParts,
) {
  const config = options.config;
  const names = config.tailnetNames;

  if (names === null) {
    return NAMES_OFF;
  }

  const dataDir = config.dataDir;
  const slotPorts = { first: config.portBase, count: countSlots(config.subnet) };

  const part = createTailnetNames({
    prefix: names.prefix,
    dataDir,
    hostID: options.hostID,
    imps: core.imps,
    api: createServicesApi({
      readCredential: () => readOAuthCredential(names.oauthFile),
      now: options.clock.now,
      fetch: options.fetch,
      stopping: core.stopping,
    }),
    serve: createServiceServe(
      (argv, runOptions) => runChecked(argv, runOptions, options.runCommand),
      (json) => parseServeStatus(json).services,
    ),
    sockets: serveTailnetSockets({
      settings: { dataDir, prefix: names.prefix },
      listen: proxy.listen,
      log: buildImpdLog('proxy'),
    }),
    isSlotTarget: (target) => isSlotTarget(target, slotPorts),
    readSuffix: async () => {
      const status = await options.readTailscale();

      const suffix = status.dnsName?.split('.').slice(1).join('.') ?? '';

      return suffix === '' ? null : suffix;
    },
    waitWithin: (work, durationMs) => waitWithin(work, durationMs, options.clock.schedule),
    log: buildImpdLog('tailnet'),
    stopping: core.stopping,
  });

  return {
    ...part,
    listAddresses: (imp: Parameters<typeof part.readUrl>[0]): Promise<ImpAddress[]> => {
      const url = part.readUrl(imp);

      if (url === null) {
        return Promise.resolve([]);
      }

      return Promise.resolve([{ kind: 'tailnet-name', url, service: null }]);
    },
  };
}
