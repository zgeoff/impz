import type { Logger } from '@logtape/logtape';
import { match } from 'ts-pattern';
import { buildErrorPage } from '../platform/http/proxy/build-error-page';
import type { ProxyRequestHandler } from '../platform/http/proxy/types';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import { startRealTimer } from '../platform/process/start-real-timer';
import type { StartTimer } from '../platform/process/start-timer';
import { buildWakeErrorPage } from '../services/wake-proxy/build-wake-error-page';
import { waitForPort } from '../services/wake-proxy/wait-for-port';
import type { createWakeProxy } from './create-parts';

type Service = ReturnType<typeof createWakeProxy>;

interface ProxyRequestDeps extends Pick<
  Parameters<Service['createRequestHandler']>[0],
  'openGuest' | 'apiPort'
> {
  readonly logger?: Pick<Logger, 'warning'>;
  readonly startTimer?: StartTimer;
  readonly serviceStartTimeoutMs?: number;
}

const SERVICE_START_TIMEOUT_MS = 30_000;

export function createProxyRequestHandler(
  deps: Readonly<ProxyRequestDeps>,
  service: Service,
): ProxyRequestHandler {
  const startTimer = deps.startTimer ?? startRealTimer;
  const logger = getImpdLogger('proxy');
  const warnings = deps.logger ?? logger;

  const requests = service.createRequestHandler({
    apiPort: deps.apiPort,
    openGuest: deps.openGuest,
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

  return (request, route, forward, readRoute) =>
    match(route)
      .with({ kind: 'imp' }, (imp) =>
        requests.sendToImp(
          request,
          {
            label: imp.label,
            public: imp.public ?? null,
            forwardsHost: imp.forwardsHost === true,
            ...(imp.until !== undefined && { until: imp.until }),
            resolve: imp.resolveRoute ?? (() => readRoute(imp)),
          },
          forward,
        ),
      )
      .with({ kind: 'api' }, () => requests.sendToApi(forward))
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
}
