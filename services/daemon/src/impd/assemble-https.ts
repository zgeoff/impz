import invariant from 'tiny-invariant';
import { requireHttpsLabel } from '../features/https/require-https-label';
import { wireHttpsService } from '../features/https/wire-https-service';
import { readServePorts } from '../host-net/net/read-serve-ports';
import type { ImpDatabase } from '../platform/db/open-database';
import { createPublicScope } from '../platform/http/proxy/build-credential-hash';
import { createPublicLimits } from '../platform/http/proxy/public-limits';
import type { ProxyIngress } from '../platform/http/proxy/types';
import { createHttpsDatabaseBindings } from './create-https-database-bindings';
import type { HttpsAssembly } from './types';

export function assembleHttps(db: ImpDatabase, options: HttpsAssembly, proxy: ProxyIngress) {
  const config = options.config.https;

  invariant(config, 'HTTPS requires a domain');

  const records = createHttpsDatabaseBindings(db);

  const service = wireHttpsService({
    ...options,
    config,
    dataDir: options.config.dataDir,
    readTailscale: options.config.tailscaleEnabled ? options.readTailscale : null,
    proxy,
    readServePorts: () => readServePorts(options.runCommand),
    ...(options.tickerTimer !== undefined && { timer: options.tickerTimer }),
    publicScope: createPublicScope(records.readPublicImp, createPublicLimits(options.clock.now)),
    listPublicImps: records.listPublicImps,
    followPublicRemoval: records.followPublicRemoval,
  });

  return {
    ...service,
    afterImps: () => requireHttpsLabel(config, records),
  };
}
