import type { RequestFacts } from '../../../api/types';
import { findHostName } from '../../../platform/http/find-host-name';
import type { TailscaleStatus } from './tailscale-status';

const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

export interface KnownHosts {
  readonly read: () => Promise<ReadonlySet<string>>;
}

interface KnownHostsDeps {
  readonly readTailscale: () => Promise<TailscaleStatus>;

  readonly apiHost: string | null;
}

export function createKnownHosts(deps: Readonly<KnownHostsDeps>): KnownHosts {
  return {
    read: async () => {
      const status = await deps.readTailscale();

      const addresses = status.ips.map(readAddressHost);

      const names = [
        ...LOOPBACK_HOSTS,
        status.hostname,
        status.dnsName,
        ...addresses,
        deps.apiHost,
      ];

      return new Set(names.filter((name) => name !== null).map((name) => name.toLowerCase()));
    },
  };
}

export function isAllowedAmbientRequest(
  request: Readonly<Pick<RequestFacts, 'host' | 'isAmbientOrigin'>>,
  hosts: ReadonlySet<string>,
): boolean {
  // a browser on a tailnet machine carries its identity on any page's request,
  // like a cookie, so the request must name a known host (DNS rebinding) and
  // come from impd's own origin, not an imp's port
  return request.host !== null && hosts.has(request.host) && request.isAmbientOrigin;
}

function readAddressHost(ip: string): string | null {
  const host = ip.includes(':') ? `[${ip}]` : ip;

  return findHostName(host);
}
