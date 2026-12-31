import { getErrorMessage } from '@impz/shared';
import type { Logger } from '@logtape/logtape';
import type { ImpRoute } from '../../platform/http/proxy/types';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { buildNotFoundPage, buildRoutePage } from './build-route-page';
import { buildWakeErrorPage } from './build-wake-error-page';
import type { createConnections } from './create-connections';
import { findServicePort } from './find-service-port';
import type { Forward, OpenedGuest, ProxyImps } from './types';
import { waitForService } from './wait-for-service';

interface ImpSenderDeps {
  readonly imps: Pick<ProxyImps, 'openGuest' | 'readImp'>;
  readonly waitForPort: (host: string, port: number, signal: AbortSignal) => Promise<boolean>;
  readonly addConnection: ReturnType<typeof createConnections>['addConnection'];
  readonly logger: Pick<Logger, 'warning'>;
}

export function createImpSender(deps: Readonly<ImpSenderDeps>) {
  return async (
    request: Request,
    route: ImpRoute,
    forward: Forward,
  ): Promise<Response | undefined> => {
    const lease = new AbortController();

    const until = AbortSignal.any([
      lease.signal,
      ...(route.until === undefined ? [] : [route.until]),
    ]);

    const signal = AbortSignal.any([request.signal, until]);
    const hasEnded = () => route.until?.aborted === true;
    let endUse: (() => void) | undefined;
    let endConnection: (() => void) | undefined;
    let released = false;
    let forwarded = false;

    const release = () => {
      if (released) {
        return;
      }

      released = true;

      signal.removeEventListener('abort', release);

      try {
        endUse?.();
      } finally {
        route.release?.();
      }
    };

    // An abort ends the use at once. Its connection ends later, when the transport has closed it.
    const finish = () => {
      endConnection?.();
      release();
    };

    const openGuest = async (): Promise<OpenedGuest | Response> => {
      try {
        signal.throwIfAborted();

        return await deps.imps.openGuest(route, signal);
      } catch (error) {
        return hasEnded() ? buildNotFoundPage(route) : buildWakeErrorPage(route, error);
      }
    };

    signal.addEventListener('abort', release, { once: true });

    try {
      const guest = await openGuest();

      if (guest instanceof Response) {
        return guest;
      }

      if (released) {
        guest.end();

        return buildNotFoundPage(route);
      }

      const imp = guest.imp;

      endUse = guest.end;

      endConnection = deps.addConnection({
        impID: imp.id,
        slot: imp.slot,
        cut: () => {
          lease.abort();
        },
      });

      if (guest.wokeMs !== null) {
        logWake(route.label, request, guest.wokeMs);
      }

      const service = route.service;
      const port = service === null ? imp.httpPort : findServicePort(imp, service);

      if (imp.id !== route.id || port === undefined || !route.isStill(imp)) {
        return buildNotFoundPage(route);
      }

      const formatFailure = (reason: string) =>
        `${route.label} is awake, but nothing answered on port ${String(port)} (${reason}).`;

      if (service !== null) {
        const refusal = await waitForService({
          route,
          imp,
          service,
          port,
          signal,
          readImp: deps.imps.readImp,
          waitForPort: deps.waitForPort,
        }).catch((error: unknown) => {
          deps.logger.warning('could not check service for {imp}: {reason}', {
            imp: route.label,
            reason: getErrorMessage(error),
          });

          return buildRoutePage(route, 503, `Could not check the service for ${route.label}.`, {
            title: 'The service is unavailable',
          });
        });

        if (refusal !== null) {
          return hasEnded() ? buildNotFoundPage(route) : refusal;
        }
      }

      if (signal.aborted) {
        return hasEnded()
          ? buildNotFoundPage(route)
          : buildRoutePage(route, 502, formatFailure('the imp stopped'));
      }

      const response = await forward(`${imp.ip}:${String(port)}`, {
        release: finish,
        signal,
        until,
        wokeMs: guest.wokeMs,
        formatFailure,
        route,
      });

      forwarded = true;

      return response;
    } finally {
      if (!forwarded) {
        finish();
      }
    }
  };
}

function logWake(label: string, request: Request, wokeMs: number): void {
  getImpdLogger('proxy')
    .with({ imp: label })
    .info('woke in {wokeMs}ms for {method} {path}', {
      wokeMs: String(wokeMs),
      method: request.method,
      path: new URL(request.url).pathname,
    });
}
