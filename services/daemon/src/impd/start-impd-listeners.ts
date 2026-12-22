import type { Config } from '../config';
import type { TailscaleStatus } from '../host-net/net/tailscale-status';
import type { Imps } from '../imps/imps/imp-service';
import type { AuthorizedKeys } from '../imps/ssh/authorized-keys';
import type { BrokerService } from '../network/broker/broker-service';
import type { DnsToken } from '../network/https/dns/dns-token';
import type { PublicRecordsLink } from '../network/https/public-records-link';
import { wireHttpsService } from '../network/https/wire-https-service';
import type { ForwardedPeers } from '../network/proxy/forwarded-peers';
import { startWakeProxy } from '../network/proxy/wake-proxy';
import type { WakeProxy } from '../network/proxy/wake-proxy';
import type { TailnetNames } from '../network/tailnet-names/tailnet-names';
import type { ApiAudit } from '../platform/audit/api-audit';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import { buildApiListenOptions } from '../surface/build-api-listen-options';
import { startPublicListener } from '../surface/oauth/public-listener';
import { startSsh } from '../surface/ssh/start-ssh';
import type { createImpdApp } from './create-impd-app';
import type { ImpdDeps } from './impd-deps';
import type { RunImpdStartupStep } from './impd-startup-steps';
import type { ImpdAccess } from './load-impd-access';
import type { ImpdStopParts } from './stop-impd';

export interface ImpdListenerParts {
  readonly api: ReturnType<typeof createImpdApp>;
  readonly access: ImpdAccess;
  readonly imps: Imps;
  readonly hostId: string;
  readonly peers: ForwardedPeers;
  readonly broker: BrokerService;
  readonly audit: ApiAudit;
  readonly authorizedKeys: AuthorizedKeys;
  readonly publicRecords: PublicRecordsLink;
  readonly dnsToken: DnsToken | null;
  readonly readTailscale: () => Promise<TailscaleStatus>;
  readonly tailnetNames: TailnetNames | null;
  readonly proxyHolder: { proxy: WakeProxy | null };
}

interface ImpdListenerStartup {
  readonly runStep: RunImpdStartupStep;
  readonly plan: Pick<ImpdStopParts, 'api' | 'publicMcp' | 'proxy' | 'https' | 'ssh'>;
}

export async function startImpdListeners(
  config: Config,
  deps: Readonly<ImpdDeps>,
  parts: Readonly<ImpdListenerParts>,
  startup: Readonly<ImpdListenerStartup>,
) {
  const runStep = startup.runStep;
  const plan = startup.plan;
  const db = deps.db;

  const api = runStep('api', () => {
    // Elysia's listen adds a process beforeExit listener that holds the app;
    // the stop removes it, so a stopped impd leaves nothing reachable
    const exitListeners = new Set(process.listeners('beforeExit'));

    const listening = parts.api.app.listen(
      buildApiListenOptions(config, deps.apiIdleTimeoutS, deps.apiHostname),
    );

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
  });

  plan.api = { stop: api.stop };

  const publicMcp = runStep('public-mcp', () =>
    config.publicMcp === null
      ? null
      : startPublicListener({
          config: config.publicMcp,
          oauth: parts.access.oauth,
          mcp: parts.api.publicMcp,
        }),
  );

  plan.publicMcp = publicMcp;

  const proxy = await runStep('proxy', async () => {
    const started = startWakeProxy({
      config,
      db,
      imps: parts.imps,
      peers: parts.peers,
      tailnetSockets:
        config.tailnetNames === null
          ? null
          : { dataDir: config.dataDir, prefix: config.tailnetNames.prefix },
      ...(deps.proxyPorts !== undefined && { ports: deps.proxyPorts }),
    });

    parts.proxyHolder.proxy = started;
    plan.proxy = started;

    await started.syncListeners();

    return started;
  });

  const https = runStep('https', () => {
    if (config.https === null) {
      return null;
    }

    const service = wireHttpsService({
      config: config.https,
      dataDir: config.dataDir,
      db,
      proxy,
      readTailscale: config.tailscaleEnabled ? parts.readTailscale : null,
      dnsToken: parts.dnsToken,
      clock: deps.clock,
      fetch: deps.fetch,
      runCommand: deps.runCommand,
    });

    parts.publicRecords.attach(service);
    service.start();

    plan.https = service;

    return service;
  });

  // not awaited, so a Tailscale API or tailscaled outage never holds up impd
  runStep('tailnet-names', () => {
    deps.background.run('sync the tailnet names', () => parts.tailnetNames?.trySync());
  });

  const brokerPort = await runStep('broker', async () => {
    const port = await parts.broker.listen(config.brokerPort);

    getImpdLogger('broker').info("credential broker on :{port} of every imp's gateway", { port });

    return port;
  });

  const ssh = await runStep('ssh', () =>
    startSsh({
      config,
      imps: parts.imps,
      hostId: parts.hostId,
      authorizedKeys: parts.authorizedKeys,
      tokens: parts.access.tokens,
      revocations: parts.access.revocations,
      audit: parts.audit,
      background: deps.background,
      now: deps.clock.now,
    }),
  );

  plan.ssh = ssh;

  return { app: api.app, stopApi: api.stop, publicMcp, proxy, https, brokerPort, ssh };
}
