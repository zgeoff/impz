import type { Config } from '../config';
import type { TailnetNames } from '../features/tailnet-names/tailnet-names';
import type { BrokerService } from '../network/broker/broker-service';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import { buildApiListenOptions } from '../surface/build-api-listen-options';
import { startPublicListener } from '../surface/oauth/public-listener';
import type { createImpdApp } from './create-impd-app';
import type { ImpdDeps } from './impd-deps';
import type { ImpdAccess } from './load-impd-access';
import type { ImpdStopParts } from './stop-impd';

export interface ImpdListenerParts {
  readonly api: ReturnType<typeof createImpdApp>;
  readonly access: ImpdAccess;
  readonly broker: BrokerService;
  readonly tailnetNames: Pick<TailnetNames, 'trySync'> | null;
}

type ImpdListenerStartup = Pick<ImpdStopParts, 'api' | 'publicMcp'>;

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

  // not awaited, so a Tailscale API or tailscaled outage never holds up impd
  deps.background.run('sync the tailnet names', () => parts.tailnetNames?.trySync());

  const brokerPort = await parts.broker.listen(config.brokerPort);

  getImpdLogger('broker').info("credential broker on :{port} of every imp's gateway", {
    port: brokerPort,
  });

  return { app: api.app, stopApi: api.stop, publicMcp, brokerPort };
}
