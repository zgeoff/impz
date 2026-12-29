import { formatHostLabel, formatImpRef } from '@impz/api';
import type { Server } from 'bun';
import { deriveSlotAddress } from '../../host-net/net/derive-slot-address';
import { listImps } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { createSemaphore } from '../../platform/process/semaphore';
import type { NetworkConfig } from '../network-config';
import { createSocketHandler } from './create-socket-handler';
import { parseHostName } from './parse-host-name';
import type { ResolvedRoute } from './read-routed-imp';
import { serveTailnetSockets } from './serve-tailnet-sockets';
import type { TailnetSocketSettings } from './serve-tailnet-sockets';
import type { SocketData } from './types';

interface PublicRequest {
  readonly dropAuthorization: boolean;
  readonly release: () => void;
}

export type ProxyRoute =
  | {
      readonly kind: 'imp';
      readonly label: string;
      readonly until?: AbortSignal;
      readonly findLabel?: () => Promise<ResolvedRoute | undefined>;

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

interface WakeProxyDeps {
  readonly config: Pick<NetworkConfig, 'proxyPort' | 'subnet' | 'portBase'>;
  readonly db: ImpDatabase;
  readonly handleRequest: (
    request: Request,
    server: ProxyServer,
    route: ProxyRoute,
  ) => Promise<Response | undefined>;

  readonly ports?: { readonly proxy: number; readonly slot: (slot: number) => number };
  readonly maxUpstreamQueueBytes?: number;
  readonly tailnetSockets?: TailnetSocketSettings | null;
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

  const syncSlot = createSemaphore(1);
  const websocket = createSocketHandler(deps.maxUpstreamQueueBytes);

  const serve = (listen: ProxyListen): ProxyServer => {
    const route = listen.kind === 'tcp' ? listen.options.route : listen.route;

    const handleRoutedRequest = async (request: Request, server: ProxyServer) => {
      const routed = await route(request);

      return deps.handleRequest(request, server, routed);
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
