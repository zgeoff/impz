import { getErrorMessage } from '@impz/shared';
import type {
  BuildErrorPage,
  GuestAddress,
  ImpIdentity,
  ImpRoute,
  PublicRequest,
  ResolvedProxyImp,
} from './types';
import { waitForService } from './wait-for-service';

export function createWakeProxy() {
  return { name: 'wake-proxy', createRequestHandler } as const;
}

interface OpenedGuest {
  readonly imp: GuestAddress;
  readonly wokeMs: number | null;
  readonly end: () => void;
}

interface RequestDeps {
  readonly apiPort: number;
  readonly openGuest: (imp: ImpIdentity, signal: AbortSignal) => Promise<OpenedGuest>;
  readonly waitForPort: (host: string, port: number, signal: AbortSignal) => Promise<boolean>;
  readonly buildErrorPage: BuildErrorPage;
  readonly buildWakeErrorPage: (name: string, error: unknown) => Response;
  readonly logWake: (label: string, request: Request, wokeMs: number) => void;
  readonly warnService: (label: string, reason: string) => void;
}

interface ForwardOptions {
  readonly release: () => void;
  readonly signal?: AbortSignal;
  readonly until?: AbortSignal;
  readonly wokeMs: number | null;
  readonly formatFailure: (reason: string) => string;
  readonly toApi: boolean;
  readonly public: Pick<PublicRequest, 'dropAuthorization'> | null;
  readonly forwardsHost: boolean;
  readonly imp: string | null;
}

type Forward = (address: string, options: ForwardOptions) => Promise<Response | undefined>;

function createRequestHandler(deps: Readonly<RequestDeps>) {
  return {
    sendToImp: (request: Request, route: ImpRoute, forward: Forward) =>
      sendToImp(deps, request, route, forward),
    sendToApi: (forward: Forward) =>
      forward(`127.0.0.1:${String(deps.apiPort)}`, {
        release: () => {},
        wokeMs: null,
        formatFailure: (reason) => `impd's API did not answer (${reason}).`,
        toApi: true,
        public: null,
        forwardsHost: false,
        imp: null,
      }),
  };
}

async function sendToImp(
  deps: Readonly<RequestDeps>,
  request: Request,
  route: ImpRoute,
  forward: Forward,
): Promise<Response | undefined> {
  const until = route.until;
  const signal = until === undefined ? request.signal : AbortSignal.any([request.signal, until]);
  const publicRequest = route.public;
  const label = route.label;
  const unavailable = 'This site is not available right now.';
  let guest: OpenedGuest | undefined;
  let released = false;
  let forwarded = false;

  const release = () => {
    if (released) {
      return;
    }

    released = true;

    signal.removeEventListener('abort', release);

    try {
      guest?.end();
    } finally {
      publicRequest?.release();
    }
  };

  signal.addEventListener('abort', release, { once: true });

  try {
    let resolved: ResolvedProxyImp | undefined;

    try {
      signal.throwIfAborted();

      resolved = await route.resolve();

      if (resolved === undefined) {
        return buildNotFoundPage(deps.buildErrorPage, route);
      }

      signal.throwIfAborted();

      guest = await deps.openGuest(resolved.imp, signal);
    } catch (error) {
      if (until?.aborted === true) {
        return buildNotFoundPage(deps.buildErrorPage, route);
      }

      return publicRequest === null
        ? deps.buildWakeErrorPage(label, error)
        : deps.buildErrorPage(503, unavailable);
    }

    if (released) {
      guest.end();

      return buildNotFoundPage(deps.buildErrorPage, route);
    }

    const imp = guest.imp;
    const wokeMs = guest.wokeMs;

    if (wokeMs !== null) {
      deps.logWake(label, request, wokeMs);
    }

    const service = resolved.service?.name;
    const port = service === undefined ? imp.httpPort : imp.servicePorts[service];

    if (imp.id !== resolved.imp.id || !resolved.isStill(imp) || typeof port !== 'number') {
      return buildNotFoundPage(deps.buildErrorPage, route);
    }

    if (service !== undefined) {
      const refusal = await waitForService({
        imp,
        service,
        port,
        signal,
        readRoute: route.resolve,
        waitForPort: deps.waitForPort,
        buildErrorPage: deps.buildErrorPage,
      }).catch((error: unknown) => {
        deps.warnService(label, getErrorMessage(error));

        const message =
          publicRequest === null ? `Could not check the service for ${label}.` : unavailable;

        return deps.buildErrorPage(503, message, 'The service is unavailable');
      });

      if (until?.aborted === true) {
        return buildNotFoundPage(deps.buildErrorPage, route);
      }

      if (refusal !== null) {
        return refusal;
      }
    }

    if (released) {
      return buildNotFoundPage(deps.buildErrorPage, route);
    }

    const response = await forward(`${imp.ip}:${String(port)}`, {
      release,
      signal,
      ...(until !== undefined && { until }),
      wokeMs,
      formatFailure: (reason) =>
        publicRequest === null
          ? `${label} is awake, but nothing answered on port ${String(port)} (${reason}).`
          : 'This site did not answer.',
      toApi: false,
      public: publicRequest,
      forwardsHost: route.forwardsHost,
      imp: label,
    });

    forwarded = true;

    return response;
  } finally {
    if (!forwarded) {
      release();
    }
  }
}

function buildNotFoundPage(buildErrorPage: BuildErrorPage, route: ImpRoute): Response {
  return route.public === null
    ? buildErrorPage(404, `There is no imp named ${route.label}.`)
    : buildErrorPage(503, 'This site is not available right now.');
}
