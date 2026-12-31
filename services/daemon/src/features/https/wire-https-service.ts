import { readFileSync } from 'node:fs';
import { getErrorMessage } from '@impz/shared';
import { ignoreRejection } from '@zgeoff/std';
import type { Clock } from '@zgeoff/std';
import type { Log } from '../../core/tables/types';
import type { ProxyIngress } from '../../services/wake-proxy/types';
import { createCertStore } from './acme/cert-store';
import { createAcmeIssuer } from './acme/create-acme-issuer';
import { createDnsProvider } from './dns/create-dns-provider';
import type { DnsProvider } from './dns/dns-provider';
import { createDnsToken } from './dns/dns-token';
import type { DnsToken } from './dns/dns-token';
import { createHttpsService } from './https-service';
import type { HttpsService } from './https-service';
import type { HttpsConfig } from './read-https-config';
import { requireHttpsLabel } from './require-https-label';
import type { ReservedHost } from './require-https-label';
import type { BuildErrorPage, ReadTailnet, StartLoop, WriteFile } from './types';

interface BuildHttpsOptions {
  readonly config: HttpsConfig;
  readonly dataDir: string;
  readonly reservedLabel: ReservedHost['label'];
  readonly imps: { readonly listImps: Parameters<typeof requireHttpsLabel>[1] };
  readonly proxy: ProxyIngress;
  readonly readTailnet: ReadTailnet | null;
  readonly readServePorts: () => Promise<readonly number[]>;
  readonly clock: Pick<Clock, 'now' | 'sleep'>;
  readonly fetch: typeof fetch;
  readonly startLoop: StartLoop;
  readonly writeFile: WriteFile;
  readonly buildErrorPage: BuildErrorPage;
  readonly log: Log;
}

interface HttpsFeature extends HttpsService {
  readonly name: 'https';

  // the address records of the domain, for another feature that keeps names on it
  readonly dns: Pick<DnsProvider, 'setA' | 'listA' | 'removeA'>;
  readonly afterImps: () => Promise<void>;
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
  const log = options.log;
  const store = createCertStore(options.dataDir, options);

  const token =
    config.dns.token === null ? null : createDnsToken(config.dns.token, options.clock.now);

  const dns = createDnsProvider(config.dns, token, options);

  const issue = createAcmeIssuer({
    directoryUrl: config.acmeDirectory,
    email: config.acmeEmail,
    caPem: config.acmeCaFile === null ? null : readFileSync(config.acmeCaFile, 'utf8'),
    store,
    dns,
    fetch: options.fetch,
    log,
  });

  const service = createHttpsService({
    config,
    store,
    issue,
    dns,
    proxy: options.proxy,
    readTailnet: options.readTailnet,
    readServePorts: options.readServePorts,
    now: options.clock.now,
    startLoop: options.startLoop,
    buildErrorPage: options.buildErrorPage,
    log,
  });

  return {
    ...service,
    name: 'https',
    dns,
    afterImps: () =>
      requireHttpsLabel(
        { apiHost: config.apiHost, label: options.reservedLabel },
        options.imps.listImps,
      ),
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
        ignoreRejection(checkDnsToken(token, log), 'checkDnsToken logs the failure');
      }

      service.start();
    },
  };
}

async function checkDnsToken(token: DnsToken, log: Log): Promise<void> {
  try {
    await token.read();
  } catch (error) {
    log.warn('{error}; DNS records and certificates wait until it holds a token', {
      error: getErrorMessage(error),
    });
  }
}
