import type { Clock } from '@zgeoff/std';
import type { Log } from '../../../core/tables/types';
import type { DnsConfig } from '../read-https-config';
import { createChalltestsrvProvider } from './create-challtestsrv-provider';
import { createCloudflareProvider } from './create-cloudflare-provider';
import type { DnsProvider } from './dns-provider';
import type { DnsToken } from './dns-token';

interface DnsProviderDeps {
  readonly clock: Pick<Clock, 'now' | 'sleep'>;
  readonly fetch: typeof fetch;
  readonly log: Pick<Log, 'warn'>;
}

export function createDnsProvider(
  config: DnsConfig,
  token: DnsToken | null,
  deps: DnsProviderDeps,
): DnsProvider {
  if (config.provider === 'challtestsrv') {
    return createChalltestsrvProvider(config.apiUrl ?? '', deps.fetch);
  }

  if (token === null) {
    throw new Error('IMP_DNS_PROVIDER=cloudflare needs a token');
  }

  return createCloudflareProvider({
    readToken: token.read,
    clock: deps.clock,
    fetch: deps.fetch,
    log: deps.log,
    ...(config.apiUrl !== null && { apiUrl: config.apiUrl }),
  });
}
