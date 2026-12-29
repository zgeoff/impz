export type DnsTokenSource =
  | { readonly kind: 'value'; readonly value: string }
  | { readonly kind: 'file'; readonly path: string };

export interface DnsConfig {
  readonly provider: 'cloudflare' | 'challtestsrv';
  readonly token: DnsTokenSource | null;
  readonly apiUrl: string | null;
}

interface PublicConfig {
  readonly ip: string;
  readonly httpsPort: number;
  readonly httpPort: number;
}

export interface HttpsConfig {
  readonly domain: string;
  readonly apiHost: string;
  readonly httpsPort: number;
  readonly httpPort: number;
  readonly dns: DnsConfig;
  readonly acmeDirectory: string;
  readonly acmeEmail: string | null;
  readonly acmeCaFile: string | null;
  readonly public: PublicConfig | null;
}

export function findHttpsLabel(
  config: Pick<HttpsConfig, 'domain' | 'apiHost'> | null,
): string | null {
  if (config === null || config.apiHost === config.domain) {
    return null;
  }

  return config.apiHost.slice(0, -(config.domain.length + 1));
}
