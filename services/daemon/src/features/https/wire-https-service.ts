import { readFileSync } from 'node:fs';
import { getErrorMessage } from '@impz/shared';
import { ignoreRejection } from '@zgeoff/std';
import type { Clock } from '@zgeoff/std';
import type { TailscaleStatus } from '../../host-net/net/tailscale-status';
import type { HttpsConfig } from '../../platform/http/proxy/https-config';
import type { ProxyIngress } from '../../platform/http/proxy/types';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { TickerTimer } from '../../platform/process/ticker';
import { createCertStore } from './acme/cert-store';
import { createAcmeIssuer } from './acme/create-acme-issuer';
import { createDnsProvider } from './dns/create-dns-provider';
import { createDnsToken } from './dns/dns-token';
import type { DnsToken } from './dns/dns-token';
import type { ListenerRouting } from './https-listeners';
import { createHttpsService } from './https-service';
import type { HttpsService } from './https-service';

interface BuildHttpsOptions {
  readonly config: HttpsConfig;
  readonly dataDir: string;
  readonly proxy: ProxyIngress;
  readonly readTailscale: (() => Promise<TailscaleStatus>) | null;
  readonly readServePorts: () => Promise<readonly number[]>;
  readonly listPublicImps: () => Promise<readonly string[]>;
  readonly publicScope: ListenerRouting;
  readonly followPublicRemoval: (onRemove: () => void) => () => void;
  readonly clock: Pick<Clock, 'now' | 'sleep'>;
  readonly fetch: typeof fetch;
  readonly timer?: TickerTimer;
}

interface HttpsFeature extends HttpsService {
  readonly name: 'https';
  readonly readHostInfo: () => Promise<{
    readonly domain: string;
    readonly apiHost: string;
    readonly dnsToken: {
      readonly isOk: boolean;
      readonly error: string | null;
      readonly at: Date;
    } | null;
  }>;
}

export function wireHttpsService(options: BuildHttpsOptions): HttpsFeature {
  const config = options.config;
  const store = createCertStore(options.dataDir);

  const token =
    config.dns.token === null ? null : createDnsToken(config.dns.token, options.clock.now);

  const dns = createDnsProvider(config.dns, token, options.clock, options.fetch);

  const issue = createAcmeIssuer({
    directoryUrl: config.acmeDirectory,
    email: config.acmeEmail,
    caPem: config.acmeCaFile === null ? null : readFileSync(config.acmeCaFile, 'utf8'),
    store,
    dns,
    fetch: options.fetch,
  });

  const service = createHttpsService({
    config,
    store,
    issue,
    dns,
    proxy: options.proxy,
    readTailscale: options.readTailscale,
    readServePorts: options.readServePorts,
    now: options.clock.now,
    listPublicImps: options.listPublicImps,
    publicScope: options.publicScope,
    ...(options.timer !== undefined && { timer: options.timer }),
  });

  let unsubscribe: (() => void) | null = null;

  const stopFollowing = (): void => {
    unsubscribe?.();
    unsubscribe = null;
  };

  return {
    ...service,
    name: 'https',
    readHostInfo: async () => {
      const status = await token?.check?.();

      return {
        domain: config.domain,
        apiHost: config.apiHost,
        dnsToken:
          status === undefined
            ? null
            : { isOk: status.isOk, error: status.error, at: new Date(status.at) },
      };
    },
    start: () => {
      if (token !== null) {
        ignoreRejection(checkDnsToken(token), 'checkDnsToken logs the failure');
      }

      unsubscribe = options.followPublicRemoval(() => {
        ignoreRejection(
          service.updatePublicRecords(),
          'updatePublicRecords logs the failure and keeps it in the records status',
        );
      });

      service.start();
    },
    stopLoops: () => {
      stopFollowing();

      return service.stopLoops();
    },
    stop: async () => {
      stopFollowing();

      await service.stop();
    },
  };
}

async function checkDnsToken(token: DnsToken): Promise<void> {
  try {
    await token.read();
  } catch (error) {
    getImpdLogger('https').warning(
      '{error}; DNS records and certificates wait until it holds a token',
      { error: getErrorMessage(error) },
    );
  }
}
