import invariant from 'tiny-invariant';
import { requireHttpsLabel } from '../features/https/require-https-label';
import { wireHttpsService } from '../features/https/wire-https-service';
import { readServePorts } from '../host-net/net/read-serve-ports';
import type { ImpDatabase } from '../platform/db/open-database';
import { readImpsByLabel } from '../platform/db/read-imps-by-label';
import { readServiceByLabel } from '../platform/db/read-service-by-label';
import type { ProxyIngress } from '../services/wake-proxy/types';
import type { HttpsAssembly } from './types';

export function assembleHttps(db: ImpDatabase, options: HttpsAssembly, proxy: ProxyIngress) {
  const config = options.config.https;

  invariant(config, 'HTTPS requires a domain');

  const service = wireHttpsService({
    ...options,
    config,
    dataDir: options.config.dataDir,
    readTailscale: options.config.tailscaleEnabled ? options.readTailscale : null,
    proxy,
    readServePorts: () => readServePorts(options.runCommand),
    ...(options.tickerTimer !== undefined && { timer: options.tickerTimer }),
  });

  return {
    ...service,
    afterImps: () =>
      requireHttpsLabel(config, {
        readImps: (label) => readImpsByLabel(db, label),
        readService: (label) => readServiceByLabel(db, label),
      }),
  };
}
