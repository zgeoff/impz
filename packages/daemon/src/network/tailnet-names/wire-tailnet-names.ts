import { runCommand } from '@impz/process-bun';
import type { TailscaleStatus } from '../../host-net/net/tailscale-status';
import type { Imps } from '../../imps/imps/imp-service';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readImpByLabel } from '../../platform/db/read-imp-by-label';
import type { CommandRunner } from '../../platform/process/command-runner';
import { runChecked } from '../../platform/process/run-checked';
import type { NetworkConfig } from '../network-config';
import type { WakeProxy } from '../proxy/wake-proxy';
import { isSlotTarget } from './is-slot-target';
import { readOAuthCredential } from './oauth-credential';
import { createServiceServe } from './service-serve';
import { createServicesApi } from './services-api';
import { createTailnetNames } from './tailnet-names';
import type { TailnetNames } from './tailnet-names';
import type { TailnetNamesConfig } from './tailnet-names-config';

interface BuildTailnetNamesOptions {
  readonly names: TailnetNamesConfig;
  readonly hostId: string;
  readonly config: Pick<NetworkConfig, 'subnet' | 'portBase' | 'dataDir'>;
  readonly proxyHolder: {
    readonly proxy: Pick<WakeProxy, 'syncListeners' | 'readSocketPath'> | null;
  };
  readonly db: ImpDatabase;
  readonly imps: Pick<Imps, 'tryLockImpId'>;
  readonly readTailscale: () => Promise<TailscaleStatus>;

  readonly now: () => number;
  readonly fetch: typeof fetch;

  readonly runCommand?: CommandRunner | undefined;
}

export function wireTailnetNames(options: BuildTailnetNamesOptions): TailnetNames {
  const names = options.names;

  return createTailnetNames({
    config: names,
    hostId: options.hostId,
    db: options.db,
    api: createServicesApi({
      readCredential: () => readOAuthCredential(names.oauthFile),
      now: options.now,
      fetch: options.fetch,
    }),
    serve: createServiceServe((argv, runOptions) =>
      runChecked(argv, runOptions, options.runCommand ?? runCommand),
    ),
    dataDir: options.config.dataDir,
    sockets: {
      sync: async () => {
        await options.proxyHolder.proxy?.syncListeners();
      },
      readPath: (impId) => options.proxyHolder.proxy?.readSocketPath(impId) ?? null,
    },

    isSlotTarget: (target) => isSlotTarget(target, options.config),
    isImpPresent: makePresenceCheck(options.imps, options.db),
    readSuffix: async () => {
      const status = await options.readTailscale();

      const suffix = status.dnsName?.split('.').slice(1).join('.') ?? '';

      return suffix === '' ? null : suffix;
    },
  });
}

/* @internal */
export function makePresenceCheck(
  imps: Pick<Imps, 'tryLockImpId'>,
  db: ImpDatabase,
): (label: string) => Promise<boolean> {
  return async (label) => {
    const imp = await readImpByLabel(db, label);

    if (imp === undefined) {
      return false;
    }

    if (imp.moveState !== null) {
      return imp.moveState !== 'moved';
    }

    const result = await imps.tryLockImpId(imp.id, (locked) =>
      Promise.resolve(locked !== undefined),
    );

    return !result.ran || result.value;
  };
}
