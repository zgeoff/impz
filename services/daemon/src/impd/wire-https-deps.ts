import type { HttpsHosts } from '../core/create/find-https-label';
import { findHttpsLabel } from '../core/create/find-https-label';
import { readServePorts } from '../host-net/net/read-serve-ports';
import { buildHttpsTools } from './build-https-tools';
import type { HttpsAssembly } from './types';

export function wireHttpsDeps(hosts: HttpsHosts, options: HttpsAssembly) {
  return {
    ...buildHttpsTools(options.tickerTimer),
    dataDir: options.config.dataDir,
    clock: options.clock,
    fetch: options.fetch,
    reservedLabel: findHttpsLabel(hosts),
    readTailnet: options.config.tailscaleEnabled ? () => readTailnet(options) : null,
    readServePorts: () => readServePorts(options.runCommand),
  };
}

async function readTailnet(options: Pick<HttpsAssembly, 'readTailscale'>) {
  const status = await options.readTailscale();

  return status.state === null && status.ip === null ? null : { address: status.ip };
}
