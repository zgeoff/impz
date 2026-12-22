import { formatHostLabel, formatImpRef } from '@impz/api';
import { readWithoutIdleLimit } from '@impz/client';
import { getErrorMessage } from '@impz/shared';
import type { Logger } from '@logtape/logtape';
import type { Server, WebSocketHandler } from 'bun';
import { deriveSlotAddress } from '../../host-net/net/derive-slot-address';
import type { ImpRuntime } from '../../imps/imps/imp-runtime';
import type { ImpRecord } from '../../platform/db/list-imps';
import { listImps, readImpById } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readImpByLabel } from '../../platform/db/read-imp-by-label';
import { buildNotFoundError } from '../../platform/errors/build-not-found-error';
import { openUpstreamSocket } from '../../platform/http/open-upstream-socket';
import { sendOrClose } from '../../platform/http/send-or-close';
import { toSendableCloseCode } from '../../platform/http/to-sendable-close-code';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { createSemaphore } from '../../platform/process/semaphore';
import { startRealTimer } from '../../platform/process/start-real-timer';
import type { StartTimer } from '../../platform/process/start-timer';
import { tapStream } from '../../platform/process/tap-stream';
import type { NetworkConfig } from '../network-config';
import { buildTailnetSocketPath } from '../tailnet-names/build-tailnet-socket-path';
import { formatTailnetService } from '../tailnet-names/collect-tailnet-services';
import { buildErrorPage } from './build-error-page';
import { HOP_HEADERS, buildUpstreamHeaders } from './build-upstream-headers';
import { buildWakeErrorPage } from './build-wake-error-page';
import { PEER_HEADER, isCallerPath } from './forwarded-peers';
import type { ForwardedPeers } from './forwarded-peers';
import { parseHostName } from './parse-host-name';
import { serveTailnetSockets } from './serve-tailnet-sockets';
import type { TailnetSocketSettings } from './serve-tailnet-sockets';

const UPSTREAM_SOCKET_TIMEOUT_MS = 10_000;

interface SocketData {
  readonly upstream: WebSocket;
  readonly release: () => void;

  readonly pending: (string | ArrayBuffer)[];
  readonly handleEarlyMessage: (event: MessageEvent<string | ArrayBuffer>) => void;
}

interface WakeProxyDeps {
  readonly config: Pick<NetworkConfig, 'apiPort' | 'proxyPort' | 'subnet' | 'portBase'>;
  readonly db: ImpDatabase;
  readonly imps: Pick<ImpRuntime, 'requireRunning' | 'tracker' | 'recordRequest'>;

  readonly logger?: Pick<Logger, 'warning'>;
  readonly peers: ForwardedPeers;

  readonly ports?: { readonly proxy: number; readonly slot: (slot: number) => number };

  readonly upstreamSocketTimeoutMs?: number;

  readonly startTimer?: StartTimer;

  // where each imp that has a tailnet service gets a socket that only its service reaches
  readonly tailnetSockets?: TailnetSocketSettings | null;
}

interface PublicRequest {
  readonly dropAuthorization: boolean;
  readonly release: () => void;
}

export type ProxyRoute =
  | {
      readonly kind: 'imp';
      readonly label: string;

      // the imp a check already approved; the request goes to it, never to whichever imp holds the label by then
      readonly authorized?: Readonly<Pick<ImpRecord, 'id' | 'project' | 'name'>>;
      readonly public?: PublicRequest;

      // the imp that held the listener's slot when it started; a request gets 404 when the imp the label names has another ID
      readonly ownerId?: string;

      // a tailnet service's socket: the imp comes from its ID, and only while its socket path is this one.
      // The service's forwarded host becomes the Host the imp sees.
      readonly socket?: { readonly impId: string; readonly path: string };
    }
  | { readonly kind: 'api' }
  | { readonly kind: 'none'; readonly hint: string }
  | { readonly kind: 'unauthorized'; readonly challenge: string }
  | { readonly kind: 'limited'; readonly detail: string; readonly retryAfterS: number };

export interface ProxyListenOptions {
  readonly port: number;
  readonly hostname?: string;
  readonly tls?: { readonly key: string; readonly cert: string };

  readonly reusePort?: boolean;
  readonly route: (request: Request) => ProxyRoute | Promise<ProxyRoute>;
}

type ProxyListen =
  | { readonly kind: 'tcp'; readonly options: ProxyListenOptions }
  | { readonly kind: 'unix'; readonly path: string; readonly route: ProxyListenOptions['route'] };

type ProxyServer = Server<SocketData>;

interface HandleWebSocketOptions {
  readonly request: Request;
  readonly server: ProxyServer;
  readonly target: string;
  readonly headers: Readonly<Headers>;
  readonly release: () => void;
}

interface UpstreamOptions {
  readonly release: () => void;
  readonly wokeMs: number | null;
  readonly formatFailure: (reason: string) => string;

  readonly toApi: boolean;
  readonly public: PublicRequest | null;
  readonly forwardsHost: boolean;

  readonly imp: string | null;
}

export interface WakeProxy {
  readonly syncListeners: () => Promise<void>;

  // stops the listener on the slot's port and its open connections; idempotent
  readonly closeSlot: (slot: number) => Promise<void>;

  readonly port: number;

  readonly readImpPort: (impId: string) => number | null;

  // Stops the imp's listener and tailnet socket with their open connections, so the next sync
  // serves new ones. An update that moves an imp calls it, because a sync that runs after the imp
  // moved back to its old host label would keep the old connections open.
  readonly closeImp: (impId: string) => Promise<void>;

  // the socket path an imp's tailnet service is served on now; null when none is
  readonly readSocketPath: (impId: string) => string | null;

  readonly startListener: (options: ProxyListenOptions) => ProxyServer;
  readonly stop: () => Promise<void>;
}

export function startWakeProxy(deps: WakeProxyDeps): WakeProxy {
  const listeners = new Map<
    string,
    { readonly slot: number; readonly label: string; readonly server: ProxyServer }
  >();

  const failedSlots = new Set<number>();

  const ports = deps.ports ?? {
    proxy: deps.config.proxyPort,
    slot: (slot: number) => deriveSlotAddress(slot, deps.config).tailnetPort,
  };

  const upstreamSocketTimeoutMs = deps.upstreamSocketTimeoutMs ?? UPSTREAM_SOCKET_TIMEOUT_MS;
  const startTimer = deps.startTimer ?? startRealTimer;
  const logger = deps.logger ?? getImpdLogger('proxy');
  const syncSlot = createSemaphore(1);

  const websocket: WebSocketHandler<SocketData> = {
    open: (ws) => {
      const upstream = ws.data.upstream;

      upstream.removeEventListener('message', ws.data.handleEarlyMessage);

      for (const message of ws.data.pending.splice(0)) {
        sendOrClose(ws, message);
      }

      upstream.addEventListener('message', (event: MessageEvent<string | ArrayBuffer>) => {
        sendOrClose(ws, event.data);
      });

      // no close can come earlier: Bun runs `open` inside server.upgrade,
      // in the same task as the upstream's open event
      upstream.addEventListener('close', (event) => {
        ws.close(toSendableCloseCode(event.code), event.reason);
      });
    },
    message: (ws, message) => {
      ws.data.upstream.send(message);
    },
    close: (ws, code, reason) => {
      ws.data.release();

      if (ws.data.upstream.readyState <= WebSocket.OPEN) {
        ws.data.upstream.close(toSendableCloseCode(code), reason);
      }
    },
  };

  const handleRequest = async (
    request: Request,
    server: ProxyServer,
    route: ProxyRoute,
  ): Promise<Response | undefined> => {
    if (route.kind === 'none') {
      return buildErrorPage(404, route.hint);
    }

    if (route.kind === 'unauthorized') {
      const page = buildErrorPage(401, 'This imp asks for a token or a password.');

      page.headers.set('www-authenticate', route.challenge);

      return page;
    }

    if (route.kind === 'limited') {
      const page = buildErrorPage(429, route.detail);

      page.headers.set('retry-after', String(route.retryAfterS));

      return page;
    }

    if (route.kind === 'api') {
      return sendUpstream(request, server, `127.0.0.1:${String(deps.config.apiPort)}`, {
        release: () => {},
        wokeMs: null,
        formatFailure: (reason) => `impd's API did not answer (${reason}).`,
        toApi: true,
        public: null,
        forwardsHost: false,
        imp: null,
      });
    }

    const name = route.label;
    const publicRequest = route.public ?? null;
    const releaseRoute = publicRequest?.release ?? (() => {});
    const opened: { release: () => void } = { release: releaseRoute };
    let running: { readonly imp: ImpRecord; readonly wokeMs: number | null };

    try {
      const routed = route.authorized === undefined ? await readRoutedImp(route) : undefined;
      const found = route.authorized ?? routed;

      if (found === undefined || (route.ownerId !== undefined && found.id !== route.ownerId)) {
        throw buildNotFoundError('imp', name);
      }

      running = await deps.imps.requireRunning({ kind: 'resolved', imp: found }, (imp) => {
        const releaseTracker = deps.imps.tracker.open(imp.id, 'proxy');

        opened.release = () => {
          releaseTracker();
          releaseRoute();
        };
      });
    } catch (error) {
      opened.release();

      return publicRequest === null
        ? buildWakeErrorPage(name, error)
        : buildErrorPage(503, 'This site is not available right now.');
    }

    const imp = running.imp;
    const wokeMs = running.wokeMs;

    if (wokeMs !== null) {
      const path = new URL(request.url).pathname;

      getImpdLogger('proxy')
        .with({ imp: name })
        .info('woke in {wokeMs}ms for {method} {path}', {
          wokeMs: String(wokeMs),
          method: request.method,
          path,
        });
    }

    try {
      await deps.imps.recordRequest(imp.id);
    } catch {}

    return sendUpstream(request, server, `${imp.ip}:${String(imp.httpPort)}`, {
      release: opened.release,
      wokeMs,
      formatFailure: (reason) =>
        publicRequest === null
          ? `${name} is awake, but nothing answered on port ${String(imp.httpPort)} (${reason}).`
          : 'This site did not answer.',
      toApi: false,
      public: publicRequest,
      forwardsHost: route.socket !== undefined,
      imp: name,
    });
  };

  const readRoutedImp = async (
    route: Extract<ProxyRoute, { kind: 'imp' }>,
  ): Promise<ImpRecord | undefined> => {
    if (route.socket === undefined) {
      return readImpByLabel(deps.db, route.label);
    }

    const imp = await readImpById(deps.db, route.socket.impId);

    const settings = deps.tailnetSockets ?? null;

    if (imp === undefined || settings === null || imp.moveState !== null) {
      return undefined;
    }

    const service = formatTailnetService(settings.prefix, formatHostLabel(imp));
    const current = buildTailnetSocketPath(settings.dataDir, imp.id, service);

    return current === route.socket.path ? imp : undefined;
  };

  const sendUpstream = async (
    request: Request,
    server: ProxyServer,
    address: string,
    options: UpstreamOptions,
  ): Promise<Response | undefined> => {
    const wokeMs = options.wokeMs;
    const release = options.release;

    const url = new URL(request.url);

    const target = `${address}${url.pathname}${url.search}`;
    const upstreamHeaders = buildUpstreamHeaders(request, server, options);

    if (options.public?.dropAuthorization === true) {
      upstreamHeaders.delete('authorization');
    }

    const client = server.requestIP(request)?.address;

    // a public client's forwarding headers are whatever it chose to send, so
    // X-Forwarded-For comes from the socket alone
    if (options.public !== null) {
      upstreamHeaders.delete('forwarded');
      upstreamHeaders.delete('x-real-ip');
      upstreamHeaders.delete('x-forwarded-for');

      if (client !== undefined) {
        upstreamHeaders.set('x-forwarded-for', client);
      }
    }

    upstreamHeaders.delete(PEER_HEADER);

    if (options.toApi && client !== undefined && isCallerPath(url.pathname)) {
      upstreamHeaders.set(PEER_HEADER, deps.peers.register(client));
    }

    if (request.headers.get('upgrade')?.toLowerCase() === 'websocket') {
      return handleWebSocket({
        request,
        server,
        target: `ws://${target}`,
        headers: upstreamHeaders,
        release,
      });
    }

    try {
      const upstream = await readWithoutIdleLimit(`http://${target}`, {
        method: request.method,
        headers: upstreamHeaders,
        body: request.body,
        redirect: 'manual',
        decompress: false,
        keepalive: false,

        // no limit on a silent answer here: an imp's long poll or a long API
        // call ends when its client's own deadline does, since a client that
        // goes away stops the upstream request too
        signal: request.signal,
      });

      const headers = new Headers(upstream.headers);

      for (const header of HOP_HEADERS) {
        headers.delete(header);
      }

      if (wokeMs !== null) {
        headers.set('x-imp-wake-ms', String(wokeMs));
      }

      const body =
        upstream.body === null
          ? null
          : tapStream(upstream.body, {
              onEnd: (end) => {
                release();

                if (end.kind === 'error') {
                  logger.warning('the upstream closed {method} {path} mid-stream: {reason}', {
                    ...(options.imp !== null && { imp: options.imp }),
                    method: request.method,
                    path: url.pathname,
                    reason: getErrorMessage(end.error),
                  });
                }
              },
            });

      if (body === null) {
        release();
      }

      return new Response(body, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers: [...headers],
      });
    } catch (error) {
      release();

      return buildErrorPage(502, options.formatFailure(getErrorMessage(error)));
    }
  };

  const handleWebSocket = async (
    options: HandleWebSocketOptions,
  ): Promise<Response | undefined> => {
    const request = options.request;
    const target = options.target;
    const release = options.release;

    const protocols = (request.headers.get('sec-websocket-protocol') ?? '')
      .split(',')
      .map((protocol) => protocol.trim())
      .filter((protocol) => protocol !== '');

    let upstream: WebSocket;
    const pending: (string | ArrayBuffer)[] = [];

    try {
      upstream = await openUpstreamSocket(target, protocols, options.headers, {
        timeoutMs: upstreamSocketTimeoutMs,
        startTimer,
      });
    } catch (error) {
      release();

      const reason = getErrorMessage(error);

      return buildErrorPage(502, `The WebSocket to ${target} failed: ${reason}`);
    }

    const handleEarlyMessage = (event: MessageEvent<string | ArrayBuffer>): void => {
      pending.push(event.data);
    };

    upstream.addEventListener('message', handleEarlyMessage);

    const upgraded = options.server.upgrade(request, {
      data: { upstream, pending, handleEarlyMessage, release },
      ...(upstream.protocol !== '' && { headers: { 'sec-websocket-protocol': upstream.protocol } }),
    });

    if (!upgraded) {
      upstream.close();

      release();

      return new Response('websocket upgrade failed', { status: 400 });
    }

    return undefined;
  };

  const serve = (listen: ProxyListen): ProxyServer => {
    const route = listen.kind === 'tcp' ? listen.options.route : listen.route;

    const handleRoutedRequest = async (request: Request, server: ProxyServer) => {
      const routed = await route(request);

      return handleRequest(request, server, routed);
    };

    const common = { idleTimeout: 0, fetch: handleRoutedRequest, websocket } as const;

    if (listen.kind === 'unix') {
      return Bun.serve<SocketData>({ ...common, unix: listen.path });
    }

    const options = listen.options;

    return Bun.serve<SocketData>({
      port: options.port,
      ...(options.hostname !== undefined && { hostname: options.hostname }),
      ...(options.tls !== undefined && { tls: options.tls }),
      ...(options.reusePort === true && { reusePort: true }),
      ...common,
    });
  };

  const startListener = (options: ProxyListenOptions): ProxyServer =>
    serve({ kind: 'tcp', options });

  const tailnetSockets = serveTailnetSockets({
    settings: deps.tailnetSockets ?? null,
    startSocket: (socket) =>
      serve({
        kind: 'unix',
        path: socket.path,
        route: () => ({
          kind: 'imp',
          label: socket.label,
          socket: { impId: socket.impId, path: socket.path },
        }),
      }),
  });

  const hint = `Use http://<imp>.imp.localhost:${String(deps.config.proxyPort)}/.`;

  const main = startListener({
    port: ports.proxy,
    route: (request) => {
      const label = parseHostName(request.headers.get('host'));

      return label === null ? { kind: 'none', hint } : { kind: 'imp', label };
    },
  });

  getImpdLogger('proxy').info('proxy on :{proxyPort}', {
    proxyPort: String(deps.config.proxyPort),
  });

  const runListenerSync = (): Promise<void> =>
    syncSlot.run(async () => {
      const imps = await listImps(deps.db);

      await tailnetSockets.syncSockets(imps);

      const wanted = new Map(imps.map((imp) => [imp.id, imp]));
      const slots = new Set(imps.map((imp) => imp.slot));

      for (const slot of failedSlots) {
        if (!slots.has(slot)) {
          failedSlots.delete(slot);
        }
      }

      for (const [id, listener] of listeners) {
        const imp = wanted.get(id);
        const label = imp === undefined ? null : formatHostLabel(imp);

        // a listener routes by the host label it started with, so a moved imp needs a new one
        if (imp?.slot !== listener.slot || label !== listener.label) {
          await listener.server.stop(true);

          listeners.delete(id);
        }
      }

      for (const imp of imps) {
        if (listeners.has(imp.id)) {
          continue;
        }

        const port = ports.slot(imp.slot);

        try {
          const label = formatHostLabel(imp);
          const route: ProxyRoute = { kind: 'imp', label, ownerId: imp.id };

          listeners.set(imp.id, {
            slot: imp.slot,
            label,
            server: startListener({ port, route: () => route }),
          });

          failedSlots.delete(imp.slot);
        } catch (error) {
          if (!failedSlots.has(imp.slot)) {
            failedSlots.add(imp.slot);

            getImpdLogger('proxy').warning('cannot listen on :{port} for {name}: {error}', {
              port: String(port),
              name: formatImpRef(imp),
              error: String(error),
            });
          }
        }
      }
    });

  const closeSlot = (slot: number): Promise<void> =>
    syncSlot.run(async () => {
      for (const [id, listener] of listeners) {
        if (listener.slot === slot) {
          await listener.server.stop(true);

          listeners.delete(id);
        }
      }
    });

  const closeImp = (impId: string): Promise<void> =>
    syncSlot.run(async () => {
      const listener = listeners.get(impId);

      if (listener !== undefined) {
        await listener.server.stop(true);

        listeners.delete(impId);
      }

      await tailnetSockets.closeSocket(impId);
    });

  return {
    syncListeners: runListenerSync,
    closeSlot,
    closeImp,
    port: main.port ?? ports.proxy,
    readImpPort: (impId) => listeners.get(impId)?.server.port ?? null,
    readSocketPath: tailnetSockets.readSocketPath,
    startListener,
    stop: async () => {
      await Promise.all([
        main.stop(true),
        ...[...listeners.values()].map((listener) => listener.server.stop(true)),
        tailnetSockets.stopSockets(),
      ]);

      listeners.clear();
    },
  };
}
