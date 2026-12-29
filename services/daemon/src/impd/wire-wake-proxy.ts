import type { Logger } from '@logtape/logtape';
import { match } from 'ts-pattern';
import type { ImpRuntime } from '../imps/imps/imp-runtime';
import type { NetworkConfig } from '../network/network-config';
import { buildErrorPage } from '../network/proxy/build-error-page';
import { buildWakeErrorPage } from '../network/proxy/build-wake-error-page';
import { createProxyForwarder } from '../network/proxy/create-proxy-forwarder';
import type { ForwardedPeers } from '../network/proxy/forwarded-peers';
import { readRoutedImp } from '../network/proxy/read-routed-imp';
import { waitForPort } from '../network/proxy/wait-for-port';
import { startWakeProxy } from '../network/proxy/wake-proxy';
import type { WakeProxy } from '../network/proxy/wake-proxy';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import { startRealTimer } from '../platform/process/start-real-timer';
import type { StartTimer } from '../platform/process/start-timer';
import { createWakeProxy } from './create-parts';

interface WakeProxyDeps extends Omit<Parameters<typeof startWakeProxy>[0], 'handleRequest'> {
  readonly config: Pick<NetworkConfig, 'apiPort' | 'proxyPort' | 'subnet' | 'portBase'>;
  readonly imps: Pick<ImpRuntime, 'openGuest'>;
  readonly peers: ForwardedPeers;
  readonly logger?: Pick<Logger, 'warning'>;
  readonly startTimer?: StartTimer;
  readonly upstreamSocketTimeoutMs?: number;
  readonly serviceStartTimeoutMs?: number;
}

const SERVICE_START_TIMEOUT_MS = 30_000;

export function wireWakeProxy(
  deps: Readonly<WakeProxyDeps>,
  service = createWakeProxy(),
): WakeProxy {
  const startTimer = deps.startTimer ?? startRealTimer;
  const logger = getImpdLogger('proxy');
  const warnings = deps.logger ?? logger;

  const forward = createProxyForwarder({
    peers: deps.peers,
    logger: warnings,
    startTimer,
    ...(deps.upstreamSocketTimeoutMs !== undefined && {
      upstreamSocketTimeoutMs: deps.upstreamSocketTimeoutMs,
    }),
  });

  const requests = service.createRequestHandler({
    apiPort: deps.config.apiPort,
    openGuest: (imp, signal) =>
      deps.imps.openGuest(
        { kind: 'resolved', imp },
        { mode: 'wake', countAs: 'proxy', isRequest: true, signal },
      ),
    waitForPort: (host, port, signal) =>
      waitForPort({
        host,
        port,
        signal,
        startTimer,
        timeoutMs: deps.serviceStartTimeoutMs ?? SERVICE_START_TIMEOUT_MS,
      }),
    buildErrorPage,
    buildWakeErrorPage,
    logWake: (label, request, wokeMs) => {
      logger.with({ imp: label }).info('woke in {wokeMs}ms for {method} {path}', {
        wokeMs: String(wokeMs),
        method: request.method,
        path: new URL(request.url).pathname,
      });
    },
    warnService: (label, reason) => {
      warnings.warning('could not check service for {imp}: {reason}', { imp: label, reason });
    },
  });

  return startWakeProxy({
    ...deps,
    handleRequest: (request, server, route) => {
      const sendUpstream = (address: string, options: Parameters<typeof forward>[3]) =>
        forward(request, server, address, options);

      return match(route)
        .with({ kind: 'imp' }, (imp) =>
          requests.sendToImp(
            request,
            {
              label: imp.label,
              public: imp.public ?? null,
              forwardsHost: imp.socket !== undefined,
              ...(imp.until !== undefined && { until: imp.until }),
              resolve: () => readRoutedImp(deps, imp),
            },
            sendUpstream,
          ),
        )
        .with({ kind: 'api' }, () => requests.sendToApi(sendUpstream))
        .with({ kind: 'none' }, (missing) => Promise.resolve(buildErrorPage(404, missing.hint)))
        .with({ kind: 'unauthorized' }, (unauthorized) => {
          const response = buildErrorPage(401, 'This imp asks for a token or a password.');

          response.headers.set('www-authenticate', unauthorized.challenge);

          return Promise.resolve(response);
        })
        .with({ kind: 'limited' }, (limited) => {
          const response = buildErrorPage(429, limited.detail);

          response.headers.set('retry-after', String(limited.retryAfterS));

          return Promise.resolve(response);
        })
        .exhaustive();
    },
  });
}
