import type { Config } from '../config';
import type { Imps } from '../imps/imps/imp-service';
import type { BrokerService } from '../network/broker/broker-service';
import type { ForwardedPeers } from '../network/proxy/forwarded-peers';
import { prepareWakeProxy } from '../network/proxy/wake-proxy';
import type { WakeProxy } from '../network/proxy/wake-proxy';
import type { TailnetNames } from '../network/tailnet-names/tailnet-names';
import type { ProxyIngress } from '../platform/http/proxy/types';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import type { AuthorizedKeys } from '../platform/ssh/authorized-keys';
import type { ApiAudit } from '../services/access/audit/api-audit';
import { buildApiListenOptions } from '../surface/build-api-listen-options';
import { startPublicListener } from '../surface/oauth/public-listener';
import { startSsh } from '../surface/ssh/start-ssh';
import type { createImpdApp } from './create-impd-app';
import { createWakeProxy } from './create-parts';
import { createProxyRequestHandler } from './create-proxy-request-handler';
import type { ImpdDeps } from './impd-deps';
import type { ImpdAccess } from './load-impd-access';
import type { ImpdStopParts } from './stop-impd';

export interface ImpdListenerParts {
  readonly api: ReturnType<typeof createImpdApp>;
  readonly access: ImpdAccess;
  readonly imps: Imps;
  readonly hostId: string;
  readonly broker: BrokerService;
  readonly audit: ApiAudit;
  readonly authorizedKeys: AuthorizedKeys;
  readonly tailnetNames: TailnetNames | null;
  readonly proxy: Pick<ReturnType<typeof prepareWakeProxy>, 'start'>;
  readonly proxyHolder: { proxy: (WakeProxy & ProxyIngress) | null };
}

type ImpdListenerStartup = Pick<ImpdStopParts, 'api' | 'publicMcp' | 'proxy' | 'ssh'>;

export async function startImpdListeners(
  config: Config,
  deps: Readonly<ImpdDeps>,
  parts: Readonly<ImpdListenerParts>,
  plan: ImpdListenerStartup,
) {
  const api = (() => {
    // Elysia's listen adds a process beforeExit listener that holds the app;
    // the stop removes it, so a stopped impd leaves nothing reachable
    const exitListeners = new Set(process.listeners('beforeExit'));

    const listening = parts.api.app.listen(buildApiListenOptions(config, deps.apiHostname));
    const added = process.listeners('beforeExit').filter((item) => !exitListeners.has(item));

    getImpdLogger('api').info('api on :{port}, data in {dataDir}', {
      port: config.apiPort,
      dataDir: config.dataDir,
    });

    const stopping: { promise: Promise<void> | null } = { promise: null };

    // Elysia's stop throws on a server it has stopped, and impd can be stopped twice
    const stop = (closeActive: boolean): Promise<void> => {
      stopping.promise ??= (async () => {
        await listening.stop(closeActive);

        for (const listener of added) {
          process.off('beforeExit', listener);
        }
      })();

      return stopping.promise;
    };

    return { app: listening, stop };
  })();

  plan.api = { stop: api.stop };

  const publicMcp =
    config.publicMcp === null
      ? null
      : startPublicListener({
          config: config.publicMcp,
          oauth: parts.access.oauth,
          mcp: parts.api.publicMcp,
          routes: parts.api.routes,
        });

  plan.publicMcp = publicMcp;

  const proxy = parts.proxy.start();

  parts.proxyHolder.proxy = proxy;
  plan.proxy = proxy;

  await proxy.syncListeners();

  // not awaited, so a Tailscale API or tailscaled outage never holds up impd
  deps.background.run('sync the tailnet names', () => parts.tailnetNames?.trySync());

  const brokerPort = await parts.broker.listen(config.brokerPort);

  getImpdLogger('broker').info("credential broker on :{port} of every imp's gateway", {
    port: brokerPort,
  });

  const ssh = await startSsh({
    config,
    imps: parts.imps,
    hostId: parts.hostId,
    authorizedKeys: parts.authorizedKeys,
    tokens: parts.access.tokens,
    revocations: parts.access.revocations,
    audit: parts.audit,
    background: deps.background,
    now: deps.clock.now,
  });

  plan.ssh = ssh;

  return { app: api.app, stopApi: api.stop, publicMcp, proxy, brokerPort, ssh };
}

type ListenerOptions = Parameters<typeof prepareWakeProxy>[0];

interface WakeProxyDeps extends Omit<ListenerOptions, 'handleRequest'> {
  readonly config: ListenerOptions['config'] &
    Pick<Config, 'apiPort'> &
    Partial<Pick<Config, 'tailnetNames' | 'dataDir'>>;
  readonly imps: Pick<Imps, 'openGuest'>;
  readonly serviceStartTimeoutMs?: number;
  readonly proxyPorts?: ListenerOptions['ports'];
}

export function wireWakeProxy(deps: Readonly<WakeProxyDeps>, service = createWakeProxy()) {
  return prepareWakeProxyIngress(deps, service).start();
}

function prepareWakeProxyIngress(
  deps: Readonly<WakeProxyDeps>,
  service: ReturnType<typeof createWakeProxy>,
) {
  const ports = deps.ports ?? deps.proxyPorts;
  const tailnetNames = deps.config.tailnetNames;
  const dataDir = deps.config.dataDir;

  const configuredSockets =
    tailnetNames && dataDir !== undefined ? { dataDir, prefix: tailnetNames.prefix } : null;

  const tailnetSockets =
    deps.tailnetSockets === undefined ? configuredSockets : deps.tailnetSockets;

  return prepareWakeProxy({
    ...deps,
    tailnetSockets,
    ...(ports !== undefined && { ports }),
    handleRequest: createProxyRequestHandler(
      {
        ...deps,
        apiPort: deps.config.apiPort,
        openGuest: (imp, signal) =>
          deps.imps.openGuest(
            { kind: 'resolved', imp },
            { mode: 'wake', countAs: 'proxy', isRequest: true, signal },
          ),
      },
      service,
    ),
  });
}

export function prepareImpdProxy(
  config: Config,
  deps: Pick<ImpdDeps, 'db' | 'proxyPorts'> & { readonly peers: ForwardedPeers },
  openGuest: Imps['openGuest'],
) {
  const wakeRequests = createWakeProxy();
  const proxy = prepareWakeProxyIngress({ ...deps, config, imps: { openGuest } }, wakeRequests);

  return { wakeRequests, proxy };
}
