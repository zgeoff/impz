import { collectHostLabels, formatHostLabel, formatServiceLabel } from '@impz/api';
import type { ImpAddress } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import type { Logger } from '@logtape/logtape';
import { ignoreRejection } from '@zgeoff/std';
import { match } from 'ts-pattern';
import type { Imp } from '../../core/write-imp/imp';
import { buildErrorPage } from '../../platform/http/proxy/build-error-page';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { createSemaphore } from '../../platform/process/semaphore';
import { startRealTimer } from '../../platform/process/start-real-timer';
import type { StartTimer } from '../../platform/process/start-timer';
import { createConnections } from './create-connections';
import { createImpSender } from './create-imp-sender';
import { createLabelMap } from './create-label-map';
import { createPortListeners } from './create-port-listeners';
import { createProxyForwarder } from './create-proxy-forwarder';
import { createSocketHandler } from './create-socket-handler';
import { PEER_HEADER, isCallerPath } from './forwarded-peers';
import type { ForwardedPeers } from './forwarded-peers';
import { parseHostName } from './parse-host-name';
import { startProxyServer } from './start-proxy-server';
import type {
  FoundLabel,
  ImpChange,
  ImpRoute,
  ListenOnPort,
  ListenOnSocket,
  ProxyImps,
  ProxyIngress,
  ProxyListener,
  ProxyRoute,
  ProxyServer,
} from './types';
import { waitForPort } from './wait-for-port';

const SERVICE_START_TIMEOUT_MS = 30_000;
const SYNC_INTERVAL_MS = 30_000;

export interface WakeProxyDeps {
  readonly settings: {
    readonly mainPort: number;

    // the port that the main page tells a caller to use
    readonly shownPort: number;
    readonly portOfSlot: (slot: number) => number;
    readonly apiPort: number;
  };
  readonly imps: ProxyImps;
  readonly peers: ForwardedPeers;

  // the name that the tailnet has for this host; null on a host that is on none
  readonly readTailnetHost: (() => Promise<string>) | null;
  readonly logger?: Pick<Logger, 'warning'> | undefined;
  readonly startTimer?: StartTimer | undefined;
  readonly serviceStartTimeoutMs?: number | undefined;
  readonly upstreamSocketTimeoutMs?: number | undefined;
  readonly maxUpstreamQueueBytes?: number | undefined;
}

type AddressedImp = Pick<Imp, 'name' | 'project' | 'slot' | 'servicePorts'>;

interface FreedLease {
  readonly impId: string;
  readonly slot: number;
}

export function createWakeProxy(deps: WakeProxyDeps) {
  const settings = deps.settings;
  const logger = deps.logger ?? getImpdLogger('proxy');
  const startTimer = deps.startTimer ?? startRealTimer;
  const labels = createLabelMap();
  const connections = createConnections();
  const websocket = createSocketHandler(deps.maxUpstreamQueueBytes);
  const reading = createSemaphore(1);

  const listeners = new Set<ProxyListener>();

  const state: {
    main: ProxyServer | null;
    unfollow: (() => void) | null;
    nextRead: Promise<void> | null;
    stopped: Promise<void> | null;
  } = { main: null, unfollow: null, nextRead: null, stopped: null };

  const forward = createProxyForwarder({
    peerHeader: PEER_HEADER,
    registerPeer: (path, address) =>
      isCallerPath(path) ? deps.peers.register(address) : undefined,
    logger,
    startTimer,
    ...(deps.upstreamSocketTimeoutMs !== undefined && {
      upstreamSocketTimeoutMs: deps.upstreamSocketTimeoutMs,
    }),
  });

  const sendToImp = createImpSender({
    imps: deps.imps,
    waitForPort: (host, port, signal) =>
      waitForPort({
        host,
        port,
        signal,
        startTimer,
        timeoutMs: deps.serviceStartTimeoutMs ?? SERVICE_START_TIMEOUT_MS,
      }),
    addConnection: connections.addConnection,
    logger,
  });

  const answerRoute = (
    request: Request,
    server: ProxyServer,
    route: ProxyRoute,
  ): Promise<Response | undefined> =>
    match(route)
      .with({ kind: 'imp' }, (imp) =>
        sendToImp(request, imp, (address, options) => forward(request, server, address, options)),
      )
      .with({ kind: 'api' }, () =>
        forward(request, server, `127.0.0.1:${String(settings.apiPort)}`, {
          release: () => {},
          signal: request.signal,
          wokeMs: null,
          formatFailure: (reason) => `impd's API did not answer (${reason}).`,
          route: null,
        }),
      )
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

  const startServer = (
    at: ListenOnPort | ListenOnSocket,
    until: AbortSignal | null = null,
  ): ProxyServer =>
    startProxyServer(
      at,
      async (request, server) => {
        let route: ProxyRoute;

        try {
          route = await at.route(request);
        } catch (error) {
          logger.warning('cannot find where a request goes: {error}', {
            error: getErrorMessage(error),
          });

          return buildErrorPage(503, 'Send the request again.', 'impd could not read its imps');
        }

        return answerRoute(request, server, endRouteWith(route, until));
      },
      websocket,
    );

  const ports = createPortListeners({
    portOfSlot: settings.portOfSlot,
    logger,
    startServer: (port, owner) =>
      startServer({ port, route: () => buildImpRoute(buildOwnLabel(owner.id, owner.label)) }),
  });

  // A caller that comes during a read waits for the next one, which starts after its request.
  const readImpsAgain = (): Promise<void> => {
    state.nextRead ??= reading.run(async () => {
      // An idle queue calls this before it returns, so the line above has stored no promise yet.
      await Promise.resolve();

      state.nextRead = null;

      await labels.runPass(() => deps.imps.listImps('shown'));
    });

    return state.nextRead;
  };

  const findKnownLabel = (label: string): FoundLabel | null => {
    const holder = labels.findHolder(label);

    if (holder === null) {
      return null;
    }

    const service = holder.service;

    return service === null
      ? buildOwnLabel(holder.id, label)
      : {
          label,
          id: holder.id,
          service,
          isStill: (imp) => formatServiceLabel(imp, service) === label,
        };
  };

  const findLabel = async (label: string): Promise<FoundLabel | null> => {
    if (labels.findHolder(label) === null) {
      await readImpsAgain();
    }

    return findKnownLabel(label);
  };

  const readMainRoute = async (request: Request): Promise<ProxyRoute> => {
    const label = parseHostName(request.headers.get('host'));
    const hint = `Use http://<imp>.imp.localhost:${String(settings.shownPort)}/.`;

    if (label === null) {
      return { kind: 'none', hint };
    }

    const found = await findLabel(label);

    return found === null
      ? { kind: 'none', hint: `There is no imp named ${label}. ${hint}` }
      : buildImpRoute(found);
  };

  const followImp = (change: ImpChange): void => {
    const id = change.after?.id ?? change.before?.id;

    if (id === undefined) {
      return;
    }

    labels.followImp(id, change.after);

    ignoreRejection(
      (async () => {
        try {
          await ports.followImp(id, change.after);
        } catch (error) {
          logger.warning('cannot change the port of {imp}: {error}', {
            imp: id,
            error: getErrorMessage(error),
          });
        }
      })(),
      'the call logs its own failure',
    );
  };

  const runSync = async (): Promise<void> => {
    await labels.runPass(() => deps.imps.listImps('shown'));
    await ports.syncPorts(labels.listImps());
  };

  const startMain = (): ProxyServer => {
    if (state.main !== null) {
      return state.main;
    }

    state.main = startServer({ port: settings.mainPort, route: readMainRoute });

    getImpdLogger('proxy').info('proxy on :{proxyPort}', {
      proxyPort: String(settings.shownPort),
    });

    return state.main;
  };

  const stop = (): Promise<void> => {
    state.stopped ??= (async () => {
      state.unfollow?.();

      await Promise.all([
        state.main?.stop(true),
        ports.closePorts(),
        ...[...listeners].map((listener) => listener.close('now')),
      ]);
    })();

    return state.stopped;
  };

  const ingress: ProxyIngress = {
    findLabel,
    listen: (options): ProxyListener => {
      if (state.stopped !== null) {
        throw new Error('impd is stopping, so it opens no more listeners');
      }

      const until = new AbortController();

      const server = startServer(options, until.signal);

      const listener: ProxyListener = {
        port: server.port ?? null,
        close: async (how) => {
          if (how === 'now') {
            until.abort();
          }

          await server.stop(how === 'now');

          listeners.delete(listener);
        },
      };

      listeners.add(listener);

      return listener;
    },
  };

  return {
    ...ingress,

    // Never reads the imps, so a stranger's guess at a name costs the same for a private imp as for
    // no imp.
    findKnownLabel,
    name: 'wake-proxy',
    hostSection: 'proxy',
    hooks: {
      afterSlotFreed: (lease: FreedLease) =>
        connections.cutLease({ impID: lease.impId, slot: lease.slot }),
    },
    readHostInfo: () => Promise.resolve({ failedPorts: ports.listFailures() }),

    listAddresses: async (imp: AddressedImp): Promise<ImpAddress[]> => {
      const local = collectHostLabels(imp).map((each): ImpAddress => ({
        kind: 'local',
        url: `http://${each.label}.imp.localhost:${String(settings.shownPort)}`,
        service: each.service,
      }));

      if (deps.readTailnetHost === null) {
        return local;
      }

      const host = await deps.readTailnetHost();

      const url = `http://${host}:${String(settings.portOfSlot(imp.slot))}`;

      return [...local, { kind: 'tailnet', url, service: null }];
    },

    // the follow comes first, so no change falls between the pass and it
    afterImps: async (): Promise<void> => {
      state.unfollow ??= deps.imps.followImps('shown', followImp);

      await runSync();
    },
    open: async () => {
      startMain();

      await ports.openPorts();

      return stop;
    },
    loops: [{ name: 'ports', everyMs: SYNC_INTERVAL_MS, run: runSync }],
    startMain,
    syncListeners: runSync,
    readPort: (): number | null => state.main?.port ?? null,
    readImpPort: ports.readPort,
    stop,
  } as const;
}

function endRouteWith(route: ProxyRoute, until: AbortSignal | null): ProxyRoute {
  if (route.kind !== 'imp' || until === null) {
    return route;
  }

  return {
    ...route,
    until: route.until === undefined ? until : AbortSignal.any([until, route.until]),
  };
}

function buildImpRoute(found: FoundLabel): ImpRoute {
  return {
    ...found,
    kind: 'imp',
    visitor: 'tailnet',
    dropsAuthorization: false,
    keepsForwardedHost: false,
  };
}

function buildOwnLabel(id: string, label: string): FoundLabel {
  return { label, id, service: null, isStill: (imp) => formatHostLabel(imp) === label };
}
