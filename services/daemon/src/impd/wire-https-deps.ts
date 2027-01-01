import type { Clock } from '@zgeoff/std';
import type { Config } from '../config';
import type { HttpsHosts } from '../core/create/find-https-label';
import { findHttpsLabel } from '../core/create/find-https-label';
import type { TickerTimer } from '../platform/process/ticker';
import type { TailscaleStatus } from '../services/access/auth/tailscale-status';
import { buildHttpsTools } from './build-https-tools';

interface HttpsAssembly {
  readonly config: Pick<Config, 'dataDir' | 'tailscaleEnabled'>;
  readonly readTailscale: () => Promise<TailscaleStatus>;
  readonly clock: Pick<Clock, 'now' | 'sleep'>;
  readonly fetch: typeof fetch;
  readonly tickerTimer?: TickerTimer;
}

export function wireHttpsDeps(hosts: HttpsHosts, options: HttpsAssembly) {
  return {
    ...buildHttpsTools(options.tickerTimer),
    dataDir: options.config.dataDir,
    clock: options.clock,
    fetch: options.fetch,
    reservedLabel: findHttpsLabel(hosts),
    readTailnet: options.config.tailscaleEnabled ? () => readTailnet(options) : null,
  };
}

async function readTailnet(options: Pick<HttpsAssembly, 'readTailscale'>) {
  const status = await options.readTailscale();

  return status.state === null && status.ip === null ? null : { address: status.ip };
}
