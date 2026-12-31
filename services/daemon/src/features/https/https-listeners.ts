import { getErrorMessage } from '@impz/shared';
import { ignoreRejection } from '@zgeoff/std';
import type { Log } from '../../core/tables/types';
import type { ProxyIngress, ProxyRoute } from '../../services/wake-proxy/types';
import type { Certificate } from './acme/cert-store';
import type { DomainNames, DomainRoute } from './parse-domain-host';
import { parseDomainHost } from './parse-domain-host';
import type { BuildErrorPage, HttpsInfo } from './types';

export interface HttpsListeners {
  readonly setCertificate: (certificate: Certificate) => void;

  // loopback and the tailnet IP, never 0.0.0.0, so a port published to the internet never reaches these listeners
  readonly setAddresses: (addresses: readonly string[]) => void;

  readonly readPorts: () => { readonly https: number | null; readonly http: number | null };

  // what the last try could not bind
  readonly readFailures: () => HttpsInfo['notListening'];
  readonly stop: () => Promise<void>;
}

interface Listener {
  readonly port: number | undefined;
  readonly stop: (closeActiveConnections?: boolean) => Promise<void>;
}

export interface ListenerRouting {
  readonly readRoute: (label: string | null, request: Request) => Promise<ProxyRoute>;
  readonly mayRedirect: (label: string | null) => Promise<boolean>;
  readonly redirectPort: number | null;
  readonly hint: string;
}

interface HttpsListenersOptions {
  readonly proxy: ProxyIngress;
  readonly domain: string;
  readonly apiHost: string;

  readonly httpsPort: number;
  readonly httpPort: number;

  readonly routing?: ListenerRouting;
  readonly buildErrorPage: BuildErrorPage;
  readonly log: Log;
}

interface AddressListeners {
  tls: { readonly listener: Listener; readonly certificate: Certificate } | null;
  redirect: Listener | null;
}

export function createHttpsListeners(options: HttpsListenersOptions): HttpsListeners {
  const domain = options.domain;
  const buildErrorPage = options.buildErrorPage;
  const log = options.log;
  const names = { domain, apiHost: options.apiHost };
  const ports = { https: options.httpsPort, http: options.httpPort };

  const byAddress = new Map<string, AddressListeners>();
  const draining = new Map<Listener, string>();
  const failed = new Map<string, string>();

  let certificate: Certificate | null = null;
  const routing = options.routing ?? buildTailnetRouting(options.proxy, domain);

  const resolveRoute = (request: Request): Promise<ProxyRoute> => {
    const parsed = parseDomainHost(request.headers.get('host'), names);

    if (parsed === null) {
      return Promise.resolve({ kind: 'none', hint: routing.hint });
    }

    const label = parsed.kind === 'api' ? null : parsed.label;

    return routing.readRoute(label, request);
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
        log.info('listening on {key}', { key });
      }

      return server;
    } catch (error) {
      const message = getErrorMessage(error);

      if (!failed.has(key)) {
        log.warn('cannot listen on {key}: {error}', { key, error: message });
      }

      failed.set(key, message);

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
    const parsed = parseDomainHost(request.headers.get('host'), names);

    if (parsed === null) {
      return buildErrorPage(404, routing.hint);
    }

    const label = parsed.kind === 'api' ? null : parsed.label;

    const mayRedirect = await routing.mayRedirect(label);

    return mayRedirect
      ? buildRedirect(request, parsed, names, routing.redirectPort ?? ports.https)
      : buildErrorPage(404, routing.hint);
  };

  const startRedirect = (address: string): Listener | null =>
    tryBind(address, 'http', () =>
      Bun.serve({
        hostname: address,
        port: ports.http,
        fetch: handleRedirectRequest,
      }),
    );

  const drainListener = async (listener: Listener, address: string): Promise<void> => {
    draining.set(listener, address);

    try {
      await stopListener(listener, false, log);
    } finally {
      draining.delete(listener);
    }
  };

  const syncListeners = (address: string): void => {
    const listeners = byAddress.get(address);

    if (listeners === undefined) {
      return;
    }

    const old = listeners.tls;

    if (certificate !== null && old?.certificate !== certificate) {
      const fresh = startTls(address, certificate);

      if (fresh !== null) {
        listeners.tls = { listener: fresh, certificate };

        if (old !== null) {
          ignoreRejection(drainListener(old.listener, address), 'stopListener logs the failure');
        }
      }
    }

    if (certificate !== null || options.routing === undefined) {
      listeners.redirect ??= startRedirect(address);
    }
  };

  return {
    setCertificate: (next) => {
      certificate = next;

      for (const address of byAddress.keys()) {
        syncListeners(address);
      }
    },
    setAddresses: (addresses) => {
      for (const [address, listeners] of byAddress) {
        if (!addresses.includes(address)) {
          ignoreRejection(
            stopListener(listeners.tls?.listener ?? null, true, log),
            'stopListener logs the failure',
          );

          ignoreRejection(
            stopListener(listeners.redirect, true, log),
            'stopListener logs the failure',
          );

          byAddress.delete(address);
          failed.delete(`${address}:${String(ports.https)}`);
          failed.delete(`${address}:${String(ports.http)}`);
        }
      }

      for (const [listener, address] of draining) {
        if (!addresses.includes(address)) {
          ignoreRejection(stopListener(listener, true, log), 'stopListener logs the failure');
        }
      }

      for (const address of addresses) {
        if (!byAddress.has(address)) {
          byAddress.set(address, { tls: null, redirect: null });
        }

        syncListeners(address);
      }
    },
    readPorts: () => {
      const running = [...byAddress.values()];

      return {
        https: running.some((listeners) => listeners.tls !== null) ? ports.https : null,
        http: running.some((listeners) => listeners.redirect !== null) ? ports.http : null,
      };
    },
    readFailures: () => Array.from(failed, ([address, error]) => ({ address, error })),
    stop: async () => {
      const servers = [
        ...[...byAddress.values()].flatMap((listeners) => [
          listeners.tls?.listener,
          listeners.redirect,
        ]),
        ...draining.keys(),
      ];

      byAddress.clear();
      draining.clear();

      await Promise.all(servers.map((server) => server?.stop(true) ?? Promise.resolve()));
    },
  };
}

function buildTailnetRouting(proxy: ProxyIngress, domain: string): ListenerRouting {
  return {
    hint: `Use https://<imp>.${domain}/.`,
    redirectPort: null,
    mayRedirect: () => Promise.resolve(true),
    readRoute: async (label) => {
      if (label === null) {
        return { kind: 'api' };
      }

      const found = await proxy.findLabel(label);

      return found === null
        ? { kind: 'none', hint: `There is no imp named ${label}.` }
        : {
            ...found,
            kind: 'imp',
            visitor: 'tailnet',
            dropsAuthorization: false,
            keepsForwardedHost: false,
          };
    },
  };
}

// the target is built from the parsed label, never from the raw Host header
function buildRedirect(
  request: Request,
  parsed: DomainRoute,
  names: DomainNames,
  httpsPort: number,
): Response {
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

async function stopListener(
  listener: Listener | null,
  closesActive: boolean,
  log: Log,
): Promise<void> {
  try {
    await listener?.stop(closesActive);
  } catch (error) {
    log.warn('cannot stop a listener: {error}', { error: getErrorMessage(error) });
  }
}
