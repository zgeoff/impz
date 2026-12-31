import type { TailscaleStatus } from '../../host-net/net/tailscale-status';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readImpByLabel } from '../../platform/db/read-imp-by-label';
import type { CommandRunner } from '../../platform/process/command-runner';
import type { TryResult } from '../../platform/process/keyed-mutex';
import { runChecked } from '../../platform/process/run-checked';
import { isSlotTarget } from './is-slot-target';
import { readOAuthCredential } from './oauth-credential';
import { createServiceServe } from './service-serve';
import { createServicesApi } from './services-api';
import { createTailnetNames } from './tailnet-names';
import type { TailnetNames } from './tailnet-names';
import type { TailnetNamesConfig } from './tailnet-names-config';

interface ImpTurns {
  readonly tryWithImp: <T>(
    id: string,
    work: (imp: object | undefined) => Promise<T>,
  ) => Promise<TryResult<T>>;
}

interface BuildTailnetNamesOptions {
  readonly names: TailnetNamesConfig;
  readonly hostId: string;
  readonly config: Parameters<typeof isSlotTarget>[1] & { readonly dataDir: string };
  readonly proxyHolder: {
    readonly proxy: {
      readonly syncListeners: () => Promise<void>;
      readonly readSocketPath: (impId: string) => string | null;
    } | null;
  };
  readonly db: ImpDatabase;
  readonly imps: ImpTurns;
  readonly readTailscale: () => Promise<TailscaleStatus>;

  readonly now: () => number;
  readonly fetch: typeof fetch;

  readonly runCommand: CommandRunner;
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
      runChecked(argv, runOptions ?? {}, options.runCommand),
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
  imps: ImpTurns,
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

    const result = await imps.tryWithImp(imp.id, (locked) => Promise.resolve(locked !== undefined));

    return !result.ran || result.value;
  };
}
