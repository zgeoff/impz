import { getErrorMessage } from '@impz/shared';
import { ignoreRejection } from '@zgeoff/std';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { buildErrorPage } from '../proxy/build-error-page';
import type { ProxyIngress } from '../proxy/types';
import type { ProxyRoute } from '../proxy/wake-proxy';
import type { Certificate } from './acme/cert-store';
import type { DomainNames, DomainRoute } from './parse-domain-host';
import { parseDomainHost } from './parse-domain-host';

export interface HttpsListeners {
  readonly setCertificate: (certificate: Certificate) => void;

  // loopback and the tailnet IP, never 0.0.0.0, so a port published to the internet never reaches these listeners
  readonly setAddresses: (addresses: readonly string[]) => void;

  readonly readPorts: () => { readonly https: number | null; readonly http: number | null };
  readonly stop: () => Promise<void>;
}

interface Listener {
  readonly port: number | undefined;
  readonly stop: (closeActiveConnections?: boolean) => Promise<void>;
}

export type ListenerScope =
  | { readonly kind: 'tailnet' }
  | {
      readonly kind: 'public';

      readonly routeImp: (label: string, request: Request) => Promise<ProxyRoute | null>;

      readonly probePublic: (label: string) => Promise<boolean>;
    };

interface HttpsListenersOptions {
  readonly proxy: ProxyIngress;
  readonly domain: string;
  readonly apiHost: string;

  readonly httpsPort: number;
  readonly httpPort: number;

  readonly scope: ListenerScope;
}

interface AddressListeners {
  tls: Listener | null;
  redirect: Listener | null;
}

export function createHttpsListeners(options: HttpsListenersOptions): HttpsListeners {
  const domain = options.domain;
  const names = { domain, apiHost: options.apiHost };
  const ports = { https: options.httpsPort, http: options.httpPort };

  const byAddress = new Map<string, AddressListeners>();
  const failed = new Set<string>();

  let certificate: Certificate | null = null;
  const scope = options.scope;

  // Docker publishes the public listener as 443, whatever its port inside
  const readRedirectPort = (): number => (scope.kind === 'public' ? 443 : ports.https);
  const hint = scope.kind === 'public' ? 'No public imp here.' : `Use https://<imp>.${domain}/.`;

  const resolveRoute = async (request: Request): Promise<ProxyRoute> => {
    const parsed = parseDomainHost(request.headers.get('host'), names);

    if (parsed === null) {
      return { kind: 'none', hint };
    }

    if (scope.kind === 'tailnet') {
      if (parsed.kind === 'api') {
        return { kind: 'api' };
      }

      return { ...parsed, findLabel: () => options.proxy.findLabel(parsed.label, 'tailnet') };
    }

    const route = parsed.kind === 'imp' ? await scope.routeImp(parsed.label, request) : null;

    return route ?? { kind: 'none', hint };
  };

  const checkRedirect = (request: Request): Promise<boolean> => {
    const parsed = parseDomainHost(request.headers.get('host'), names);

    if (parsed === null || scope.kind === 'tailnet') {
      return Promise.resolve(parsed !== null);
    }

    return parsed.kind === 'imp' ? scope.probePublic(parsed.label) : Promise.resolve(false);
  };

  const tryBind = (
    address: string,
    kind: 'https' | 'http',
    start: () => Listener,
  ): Listener | null => {
    const key = `${address}:${String(ports[kind])}`;

    try {
      const server = start();

      ports[kind] = server.port ?? ports[kind];

      if (failed.delete(key)) {
        getImpdLogger('https').info('listening on {key}', { key });
      }

      return server;
    } catch (error) {
      if (!failed.has(key)) {
        failed.add(key);

        getImpdLogger('https').warning('cannot listen on {key}: {error}', {
          key,
          error: getErrorMessage(error),
        });
      }

      return null;
    }
  };

  const startTls = (address: string, current: Certificate): Listener | null =>
    tryBind(address, 'https', () => {
      const listener = options.proxy.listen({
        hostname: address,
        port: ports.https,
        tls: { key: current.keyPem, cert: current.chainPem },
        reusePort: true,
        route: resolveRoute,
      });

      return {
        port: listener.port ?? undefined,
        stop: (closeActive) => {
          const how = closeActive === true ? 'now' : 'after-requests';

          return listener.close(how);
        },
      };
    });

  const handleRedirectRequest = async (request: Request) => {
    const isRedirected = await checkRedirect(request);

    return isRedirected
      ? buildRedirect(request, names, readRedirectPort(), hint)
      : buildErrorPage(404, hint);
  };

  const startRedirect = (address: string): Listener | null =>
    tryBind(address, 'http', () =>
      Bun.serve({
        hostname: address,
        port: ports.http,
        fetch: handleRedirectRequest,
      }),
    );

  const startMissing = (address: string): void => {
    const listeners = byAddress.get(address);

    if (certificate === null || listeners === undefined) {
      return;
    }

    listeners.tls ??= startTls(address, certificate);
    listeners.redirect ??= startRedirect(address);
  };

  return {
    setCertificate: (next) => {
      certificate = next;

      for (const [address, listeners] of byAddress) {
        const old = listeners.tls;

        // the new listener binds next to the old one (SO_REUSEPORT), then
        // the old one stops taking connections and lets its own finish;
        // Bun cannot swap the certificate of a running server
        const fresh = old === null ? null : startTls(address, next);

        if (old !== null && fresh !== null) {
          listeners.tls = fresh;

          ignoreRejection(stopListener(old, false), 'stopListener logs the failure');
        }

        startMissing(address);
      }
    },
    setAddresses: (addresses) => {
      for (const [address, listeners] of byAddress) {
        if (!addresses.includes(address)) {
          ignoreRejection(stopListener(listeners.tls, true), 'stopListener logs the failure');
          ignoreRejection(stopListener(listeners.redirect, true), 'stopListener logs the failure');

          byAddress.delete(address);
        }
      }

      for (const address of addresses) {
        if (!byAddress.has(address)) {
          byAddress.set(address, { tls: null, redirect: null });
        }

        startMissing(address);
      }
    },
    readPorts: () => {
      const running = [...byAddress.values()];

      return {
        https: running.some((listeners) => listeners.tls !== null) ? ports.https : null,
        http: running.some((listeners) => listeners.redirect !== null) ? ports.http : null,
      };
    },
    stop: async () => {
      const servers = [...byAddress.values()].flatMap((listeners) => [
        listeners.tls,
        listeners.redirect,
      ]);

      byAddress.clear();

      await Promise.all(servers.map((server) => server?.stop(true) ?? Promise.resolve()));
    },
  };
}

// the target is built from the parsed label, never from the raw Host header
function buildRedirect(
  request: Request,
  names: DomainNames,
  httpsPort: number,
  hint: string,
): Response {
  const parsed = parseDomainHost(request.headers.get('host'), names);

  if (parsed === null) {
    return buildErrorPage(404, hint);
  }

  const url = new URL(request.url);

  const port = httpsPort === 443 ? '' : `:${String(httpsPort)}`;

  return new Response(null, {
    status: 308,
    headers: {
      location: `https://${buildHostname(parsed, names)}${port}${url.pathname}${url.search}`,
    },
  });
}

function buildHostname(route: DomainRoute, names: DomainNames): string {
  return route.kind === 'api' ? names.apiHost : `${route.label}.${names.domain}`;
}

async function stopListener(listener: Listener | null, closesActive: boolean): Promise<void> {
  try {
    await listener?.stop(closesActive);
  } catch (error) {
    getImpdLogger('https').warning('cannot stop a listener: {error}', {
      error: getErrorMessage(error),
    });
  }
}
