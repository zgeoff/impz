export interface HttpsHosts {
  readonly domain: string;
  readonly apiHost: string;
}

export function findHttpsLabel(hosts: HttpsHosts | null): string | null {
  if (hosts === null || hosts.apiHost === hosts.domain) {
    return null;
  }

  return hosts.apiHost.slice(0, -(hosts.domain.length + 1));
}
