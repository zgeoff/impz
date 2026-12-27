import { readFileSync } from 'node:fs';
import { getErrorMessage } from '@impz/shared';
import { ignoreRejection } from '@zgeoff/std';
import type { Clock } from '@zgeoff/std';
import { readServePorts } from '../../host-net/net/read-serve-ports';
import type { TailscaleStatus } from '../../host-net/net/tailscale-status';
import type { ImpDatabase } from '../../platform/db/open-database';
import { listPublicImpNames, readPublicImp } from '../../platform/db/read-public-imp';
import type { CommandRunner } from '../../platform/process/command-runner';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { WakeProxy } from '../proxy/wake-proxy';
import { createCertStore } from './acme/cert-store';
import { createAcmeIssuer } from './acme/create-acme-issuer';
import { createDnsProvider } from './dns/create-dns-provider';
import type { DnsToken } from './dns/dns-token';
import type { HttpsConfig } from './https-config';
import type { HttpsService } from './https-service';
import { createHttpsService } from './https-service';

interface BuildHttpsOptions {
  readonly config: HttpsConfig;
  readonly dataDir: string;
  readonly db: ImpDatabase;
  readonly proxy: Pick<WakeProxy, 'startListener'>;
  readonly readTailscale: (() => Promise<TailscaleStatus>) | null;

  readonly dnsToken: DnsToken | null;
  readonly clock: Pick<Clock, 'now' | 'sleep'>;
  readonly fetch: typeof fetch;
  readonly runCommand: CommandRunner;
}

export function wireHttpsService(options: BuildHttpsOptions): HttpsService {
  const config = options.config;
  const store = createCertStore(options.dataDir);
  const dns = createDnsProvider(config.dns, options.dnsToken, options.clock, options.fetch);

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
    readServePorts: () => readServePorts(options.runCommand),
    now: options.clock.now,
    listPublicImps: () => listPublicImpNames(options.db),
    readPublicImpByLabel: (label) => readPublicImp(options.db, label),
  });

  // The update call writes the records of an imp that took another host label itself, so its
  // caller learns when the record is not written yet.
  const unsubscribe = options.db.log.subscribe((event) => {
    if (event.ev === 'ImpRemoved' && event.imp.publicAuth !== null) {
      ignoreRejection(
        service.updatePublicRecords(),
        'updatePublicRecords logs the failure and keeps it in the records status',
      );
    }
  });

  return {
    ...service,
    start: () => {
      if (options.dnsToken !== null) {
        ignoreRejection(checkDnsToken(options.dnsToken), 'checkDnsToken logs the failure');
      }

      service.start();
    },
    stopLoops: () => {
      unsubscribe();

      return service.stopLoops();
    },
    stop: async () => {
      unsubscribe();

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
