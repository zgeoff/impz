import type { Clock } from '@zgeoff/std';
import type { DnsConfig } from '../../../platform/http/proxy/https-config';
import { createChalltestsrvProvider } from './create-challtestsrv-provider';
import { createCloudflareProvider } from './create-cloudflare-provider';
import type { DnsProvider } from './dns-provider';
import type { DnsToken } from './dns-token';

export function createDnsProvider(
  config: DnsConfig,
  token: DnsToken | null,
  clock: Pick<Clock, 'now' | 'sleep'>,
  fetch: typeof globalThis.fetch,
): DnsProvider {
  if (config.provider === 'challtestsrv') {
    return createChalltestsrvProvider(config.apiUrl ?? '', fetch);
  }

  if (token === null) {
    throw new Error('IMP_DNS_PROVIDER=cloudflare needs a token');
  }

  return createCloudflareProvider({
    readToken: token.read,
    clock,
    fetch,
    ...(config.apiUrl !== null && { apiUrl: config.apiUrl }),
  });
}
