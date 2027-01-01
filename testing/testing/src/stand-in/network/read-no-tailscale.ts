import type { TailscaleStatus } from '@impz/daemon/host/services/access/auth/tailscale-status';

export function readNoTailscale(): Promise<TailscaleStatus> {
  return Promise.resolve({ state: null, hostname: null, dnsName: null, ip: null, ips: [] });
}
